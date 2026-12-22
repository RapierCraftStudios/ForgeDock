#!/usr/bin/env node
// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later

// Must stay the first import: defaults windowsHide for detached/background runs on Windows (see module).
import "./win-hide-children.mjs";
import { fileURLToPath } from "url";
import { dirname, join, relative, resolve, sep } from "path";
import { mkdir, lstat, readlink, readdir, unlink, readFile, writeFile } from "fs/promises";
import {
  existsSync,
  lstatSync,
  readFileSync,
  writeFileSync,
  renameSync,
  unlinkSync,
} from "fs";
import { gitignoreAdditions } from "./lean/toolstate.mjs";
import { HOLD_LABEL, ensureHoldLabel, closingRefs, releaseHeld, staleHolds, STALE_HOLD_DAYS, holdComment, holdStatus, releaseExpired, holdEventsArgs, latestLabeledAt, DEFAULT_HOLD_TTL_H } from "./lean/hold.mjs";
import { execSync, execFileSync, spawnSync } from "child_process";
import { homedir } from "os";
import https from "https";
import {
  makeCtx,
  runJourney,
  forge,
  read,
  review,
  celebrate,
  maybeOfferDemo,
  findMarkdownFiles,
  parseInstallTier,
  writeForgeYaml,
  backupForgeYaml,
  backfillForgeYaml,
  manualLowConfidenceKeys,
  isEphemeralCachePath,
  writeInstallReceipt,
  persistHome,
  PIPELINE_SCRIPTS,
  resolveClaudeConfigDir,
  setupAfterRead,
} from "./journey.mjs";
import { SPLASH_PLUGIN, splashState, uninstallSplash } from "./splash-install.mjs";
import {
  deriveWorkflowLabels,
  FINDINGS_LANE_LABEL,
  classifyFindingStatus,
  hasWorkflowLabel,
  normalizePriority,
  parseSatelliteRepos,
  buildHeartbeatBatchQuery,
  parseHeartbeatBatchResponse,
  chunkArray,
} from "./watch-utils.mjs";
import {
  removeSessionStartHook,
  removeSubagentStopHook,
  removePreToolUseHook,
  removeSubagentStopEnforceHook,
} from "./settings-hook.mjs";
import {
  resolveState,
  setOptOut,
  clearNudgeSeen,
  detectClaudeVersion,
  loadBreakpoints,
  hasFeature,
  setPersistedHomeState,
  getInstalledCommandsDriftStatus,
} from "./registry.mjs";
import { renderMark, ember } from "./cinema.mjs";
import { checkPrereqs, offerInstall } from "./prereqs.mjs";
import { guideText, guideWidth, useAnsi } from "./guide.mjs";
import { topLevelHelp, fullHelp } from "./help-text.mjs";
import {
  renderLogo,
  getLogoTagline,
  table,
  input,
  confirm,
  dim,
  green,
  yellow,
  cyan,
  createProgressBar,
  RESET,
  BOLD,
  GREEN,
  RED,
  YELLOW,
  CYAN,
} from "./tui.mjs";
import { buildMinimalForgeYaml } from "./init-detect.mjs";
import { checkContext, refreshContextFlow } from "./review-context.mjs";
import { runConfigCommand } from "./config-history.mjs";
import { validateForgeYaml } from "./config-schema.mjs";
import { botTokenStatus } from "./bot-token-status.mjs";
import { assessForgeHome, isProblem as forgeHomeIsProblem, describe as describeForgeHome, readUserForgeHomeWin, clearUserForgeHomeWin, hookScriptTree } from "./forge-home-check.mjs";
import { applyAuthEnv, startAuthRefresh, doctorAppAuth, AUTH_REFRESH_COMMANDS } from "./auth/app-token.mjs";
import {
  parseNameStatusDiff,
  classifyCommandChanges,
  countBreakingCommits,
  parseGitHubOwnerRepo,
  classifyConventionalCommitLines,
  formatUpdateChangelogSummary,
  formatVersionAvailableSummary,
} from "./forge-utils.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

/**
 * Resolve the real ForgeDock installation root, guarding against the case
 * where forgedock.mjs is executed from inside a git worktree.
 *
 * A git worktree always has a `.git` FILE (not directory) at its root that
 * points back to the main repository's `.git` directory. When forgedock runs
 * from a worktree, `dirname(__dirname)` resolves to the ephemeral worktree
 * path — causing symlinks in `~/.claude/commands/` to point inside the
 * worktree. After the worktree is cleaned up, those symlinks become dangling
 * refs and all slash commands fail.
 *
 * Detection: if `dir/.git` is a regular file, we are inside a worktree.
 * Resolution: run `git rev-parse --git-common-dir` (cwd: dir) which returns
 * the path to the main `.git` directory; its parent is the stable repo root.
 *
 * Falls back to `dir` unchanged when:
 *  - `dir/.git` is a directory (normal git clone — already correct)
 *  - `dir/.git` does not exist (npm-installed package — already correct)
 *  - Any error occurs (git not available, unexpected structure, etc.)
 *
 * @param {string} dir - Candidate FORGE_HOME (typically dirname(__dirname))
 * @returns {string} Stable repo root, or `dir` if no worktree is detected
 */
function resolveRealForgeHome(dir) {
  try {
    const gitEntry = join(dir, ".git");
    let stat;
    try {
      stat = lstatSync(gitEntry);
    } catch {
      // ENOENT → npm-installed package with no .git at all — return as-is
      return dir;
    }
    if (!stat.isFile()) {
      // .git is a directory → normal git clone, already points at the real root
      return dir;
    }
    // .git is a file → we are inside a git worktree.
    // `git rev-parse --git-common-dir` returns the path to the shared .git dir
    // of the main worktree.  On some git versions the path is relative to cwd,
    // so resolve it against `dir` before taking dirname.
    const commonDir = execSync("git rev-parse --git-common-dir", {
      cwd: dir,
      encoding: "utf-8",
      stdio: ["pipe", "pipe", "pipe"],
      timeout: 5000,
    }).trim();
    // dirname(".git") = "." when commonDir is a bare ".git" string
    const mainRepoRoot = dirname(resolve(dir, commonDir));
    return mainRepoRoot;
  } catch {
    // Any failure (git not found, exit non-zero, etc.) — fail safe
    return dir;
  }
}

const FORGE_HOME = resolveRealForgeHome(dirname(__dirname));
const COMMANDS_DIR = join(FORGE_HOME, "commands");

// Resolve home cross-platform: HOME on Unix, USERPROFILE on Windows, with
// os.homedir() as the always-available fallback (no hard exit — see #744).
const HOME = process.env.HOME || process.env.USERPROFILE || homedir();

// ---------------------------------------------------------------------------
// Install-mode path resolution
// ---------------------------------------------------------------------------
// ForgeDock installs commands globally, to ~/.claude/. That is the only
// location the installer (bin/journey.mjs: forge()) ever writes to — it
// resolves its target from ctx.home (HOME/USERPROFILE/os.homedir()), never
// from process.cwd(). A prior refactor (#1288/#1500) added a project-scoped-
// by-default detection layer here without updating the installer to match,
// producing a split-brain where status/doctor/uninstall could report a
// "project-scoped" location that install() never actually wrote to (see
// #1589). This was backed out: detection now always agrees with what the
// installer does.
//
// --global is still accepted as a CLI flag for backward compatibility with
// existing invocations, but it is now a no-op — global is the only supported
// install location.

//
// The directory itself honours CLAUDE_CONFIG_DIR (forge#4173): Claude Code
// reads commands/settings from there when it is set, so install, doctor,
// status and uninstall all resolve it through the one shared helper the
// journey installer uses — never a hard-coded ~/.claude.
const GLOBAL_CLAUDE_DIR = resolveClaudeConfigDir(process.env, HOME);
/** Display form of GLOBAL_CLAUDE_DIR for user-facing messages. */
const CLAUDE_DIR_LABEL = GLOBAL_CLAUDE_DIR === join(HOME, ".claude") ? "~/.claude" : GLOBAL_CLAUDE_DIR;

/**
 * Resolve the install target directories for the current invocation.
 * Always resolves to the global (~/.claude) location — see the block
 * comment above for why project-scoped resolution was removed.
 *
 * @returns {{ targetDir: string, scriptsTargetDir: string, manifestPath: string, isGlobal: boolean }}
 */
function resolveInstallPaths() {
  return {
    targetDir: join(GLOBAL_CLAUDE_DIR, "commands"),
    scriptsTargetDir: join(GLOBAL_CLAUDE_DIR, "scripts"),
    manifestPath: join(GLOBAL_CLAUDE_DIR, "forgedock", "copied-commands.json"),
    isGlobal: true,
  };
}

/**
 * Resolve install paths for uninstall/update/doctor/status. Kept as a
 * distinct entry point (rather than calling resolveInstallPaths() directly)
 * since these commands conceptually "detect" an existing install; today
 * that always resolves to the same global location as resolveInstallPaths().
 *
 * @returns {{ targetDir: string, scriptsTargetDir: string, manifestPath: string, isGlobal: boolean }}
 */
function detectInstallPaths() {
  return resolveInstallPaths();
}

const SCRIPTS_DIR = join(FORGE_HOME, "scripts");

/**
 * True when a link at ~/.claude/<kind>/<rel> points at a ForgeDock-owned
 * source: the package file, or its copy in the persisted ~/.forge home
 * (persistHome(), #1943, makes npm installs link there). Path-only, so links
 * left dangling after ~/.forge is deleted still count as ours (#4962).
 */
function isOwnedLinkTarget(dest, src, kind, rel) {
  return (
    dest === src ||
    resolve(dest) === resolve(join(HOME, ".forge", kind, rel))
  );
}

// PIPELINE_SCRIPTS (the allowlist of universal pipeline-agent scripts linked
// to ~/.claude/scripts/) is defined in journey.mjs — forge()'s
// linkPipelineScripts() step is what writes them there (forge#1885,
// restoring the linkScripts() step dropped from the legacy install()/
// update() flow). Imported here so uninstall() removes exactly what forge()
// installs, off a single source of truth.
//
// Internal tooling (gen-logo.mjs, verify-*.sh) lives in scripts/ but is NOT
// covered here — those scripts are invoked directly via $FORGE_HOME/scripts/ by
// review-pr.md and quality-gate.md and should not pollute the user's Claude
// scripts namespace (forge#715).

// Journey flags are stripped from positionals and fed to makeCtx via ctx().
// --minimal is init-only. Subcommands with their own flag parsing (run,
// run-issue, demo) receive restArgs — everything after the command token.
const rawArgs = process.argv.slice(2);
const FLAGS = new Set(["--fast", "--manual", "--verbose", "--minimal", "--extras", "--refresh-context", "--no-splash"]);
const flags = rawArgs.filter((a) => FLAGS.has(a));
// --global is stripped from positionals/restArgs for backward compatibility
// with existing invocations, but is otherwise a no-op — see the install-mode
// path resolution block above (global is now the only install location).
const positional = rawArgs.filter((a) => !FLAGS.has(a) && a !== "--global");
// `setup` is the plain-language name of the guided install (#5303).
const command = !positional[0] || positional[0] === "setup" ? "install" : positional[0];
const cmdIdx = rawArgs.findIndex((a) => !FLAGS.has(a) && a !== "--global");
const restArgs = cmdIdx === -1 ? [] : rawArgs.slice(cmdIdx + 1).filter((a) => a !== "--global");

// ---------------------------------------------------------------------------
// SessionStart hook — settings.json helpers
// ---------------------------------------------------------------------------

/**
 * Path to the user-level Claude Code settings file.
 * This is where the SessionStart hook entry is written/removed.
 */
const CLAUDE_SETTINGS_PATH = join(GLOBAL_CLAUDE_DIR, "settings.json");

/**
 * Check whether a hook command string refers to the ForgeDock SessionStart hook.
 *
 * Uses a platform-safe RegExp that matches both POSIX forward-slash paths
 * (Linux/macOS) and Windows backslash paths, so uninstall can locate and
 * remove the hook even when FORGE_HOME was different at install time.
 *
 * @param {string} command - The command string from a hook entry.
 * @returns {boolean}
 */
function isForgeSessionStartHook(command) {
  // Match: ...bin[/\]hooks[/\]session-start.mjs (quote-terminated or EOL)
  return /[/\\]bin[/\\]hooks[/\\]session-start\.mjs["']?\s*$/.test(command);
}

/**
 * Strip JSONC syntax (single-line comments, block comments, trailing commas)
 * from a raw JSON string, returning a plain JSON string that JSON.parse() accepts.
 *
 * Handles settings.json files that Claude Code's own editor may annotate
 * with comments and trailing commas.
 *
 * @param {string} raw - Raw text of a JSONC file.
 * @returns {string} - Valid JSON string.
 */
function stripJsonc(raw) {
  let result = "";
  let i = 0;
  const len = raw.length;

  while (i < len) {
    const ch = raw[i];

    // Inside a string literal — copy until unescaped closing quote
    if (ch === '"') {
      result += ch;
      i++;
      while (i < len) {
        const sc = raw[i];
        result += sc;
        if (sc === "\\" && i + 1 < len) {
          i++;
          result += raw[i];
        } else if (sc === '"') {
          break;
        }
        i++;
      }
      i++;
      continue;
    }

    // Single-line comment — skip until newline
    if (ch === "/" && i + 1 < len && raw[i + 1] === "/") {
      while (i < len && raw[i] !== "\n") i++;
      continue;
    }

    // Block comment — skip until */
    if (ch === "/" && i + 1 < len && raw[i + 1] === "*") {
      i += 2;
      while (i + 1 < len && !(raw[i] === "*" && raw[i + 1] === "/")) i++;
      if (i + 1 < len) i += 2; // only advance past */ if terminator was found
      continue;
    }

    // Trailing comma — skip if next structural char (past whitespace and
    // comments) is } or ].
    // This must run OUTSIDE the string-literal branch above so string content
    // containing ",}" or ",]" is never touched.
    // The lookahead skips whitespace AND inline comments so that patterns like
    //   `value, /* note */ }` or `value, // note\n}` are handled correctly.
    if (ch === ",") {
      let j = i + 1;
      // Advance j past whitespace and comments
      let advanced = true;
      while (advanced && j < len) {
        advanced = false;
        // Skip whitespace
        while (
          j < len &&
          (raw[j] === " " ||
            raw[j] === "\t" ||
            raw[j] === "\r" ||
            raw[j] === "\n")
        ) {
          j++;
          advanced = true;
        }
        // Skip single-line comment
        if (j + 1 < len && raw[j] === "/" && raw[j + 1] === "/") {
          while (j < len && raw[j] !== "\n") j++;
          advanced = true;
        }
        // Skip block comment
        if (j + 1 < len && raw[j] === "/" && raw[j + 1] === "*") {
          j += 2;
          while (j + 1 < len && !(raw[j] === "*" && raw[j + 1] === "/")) j++;
          if (j + 1 < len) j += 2; // only advance past */ if terminator was found
          advanced = true;
        }
      }
      if (j < len && (raw[j] === "}" || raw[j] === "]")) {
        i++;
        continue; // skip trailing comma
      }
    }

    result += ch;
    i++;
  }

  return result;
}

/**
 * Read ~/.claude/settings.json, returning a parsed object.
 * Returns an empty object if the file does not exist.
 * Tolerates JSONC syntax (comments, trailing commas) that Claude Code's
 * own settings editor may insert.
 * Throws if the file exists but cannot be parsed even after JSONC stripping.
 *
 * @returns {object}
 */
function readClaudeSettings() {
  try {
    const raw = readFileSync(CLAUDE_SETTINGS_PATH, "utf-8");
    return JSON.parse(stripJsonc(raw));
  } catch (err) {
    if (err.code === "ENOENT") return {};
    throw err;
  }
}

/**
 * Atomically write text content to a file.
 * Uses a .forgedock.tmp sibling + renameSync to avoid partial writes on
 * crash or SIGINT. Cleans up the tmp file on failure. (ref: forge#813)
 *
 * @param {string} filePath - Absolute path to write
 * @param {string} content  - UTF-8 string content
 */
function atomicWriteFile(filePath, content) {
  const tmpPath = filePath + ".forgedock.tmp";
  try {
    writeFileSync(tmpPath, content, "utf-8");
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      /* already gone or never created */
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Version + splash — read package.json version and render branded logo
// ---------------------------------------------------------------------------

function getVersion() {
  try {
    const pkg = JSON.parse(
      readFileSync(join(FORGE_HOME, "package.json"), "utf-8"),
    );
    return pkg.version || "";
  } catch {
    return "";
  }
}

/**
 * Read the branch that owns the source currently being executed.
 *
 * This is deliberately best-effort: diagnostics should still identify the
 * source path and version when the checkout has no readable branch ref.
 *
 * @param {string} [dir]
 * @returns {string|null}
 */
function getGitBranch(dir = FORGE_HOME) {
  try {
    const branch = execFileSync(
      "git",
      ["rev-parse", "--abbrev-ref", "HEAD"],
      { cwd: dir, encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    return branch || null;
  } catch {
    return null;
  }
}

/**
 * Describe the source path the current CLI process resolves from.
 *
 * @param {string|null} [branch]
 * @returns {string}
 */
function formatSourceIdentity(branch = null) {
  const version = getVersion() || "unknown";
  const branchLabel = branch ? `, branch ${branch}` : "";
  return `${FORGE_HOME} (v${version}${branchLabel})`;
}

/**
 * Compare two dotted version strings component-wise (numeric, not
 * lexicographic — "1.9.0" must compare as older than "1.10.0").
 * Each component's leading numeric prefix is used (e.g. a prerelease-suffixed
 * component like "3-beta" compares as 3, not 0 — parseInt reads the leading
 * digits and stops at the first non-digit character, unlike Number() which
 * would reject the whole component as NaN). Components with no leading
 * numeric prefix, or missing components, are treated as 0.
 *
 * Note: `parseInt(n, 10)` is used deliberately, not `Number(n)`. This means
 * component parsing only targets plain decimal digit runs — it does not
 * interpret hex (`"0x10"`) or exponential (`"1e3"`) numeric-literal forms
 * the way `Number()` would. That's intentional: real semver/npm version
 * segments are never hex- or exponential-shaped, and swapping back to
 * `Number()` to "fix" that mismatch would reintroduce the prerelease-suffix
 * coercion bug this function was fixed for (see the note above).
 *
 * @param {string} a
 * @param {string} b
 * @returns {number} negative if a < b, positive if a > b, 0 if equal
 */
function compareVersions(a, b) {
  const pa = String(a)
    .split(".")
    .map((n) => parseInt(n, 10) || 0);
  const pb = String(b)
    .split(".")
    .map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const na = pa[i] || 0;
    const nb = pb[i] || 0;
    if (na !== nb) return na - nb;
  }
  return 0;
}

/**
 * Fetch the latest published version of the `forgedock` package straight
 * from the npm registry over HTTPS.
 *
 * Deliberately does NOT shell out to `npm view` — on some Windows setups
 * `execSync("npm view ...")` reliably hangs until the timeout kills it
 * (npm.cmd spawned via cmd.exe), even though the same command runs
 * instantly from an interactive shell. A direct registry request has no
 * such dependency on npm being on PATH or well-behaved under a subshell,
 * and matches what npm's own update-notifier does internally.
 *
 * Resolves to "" (never rejects) on any failure — offline, DNS failure,
 * non-200 response, oversized response body, malformed JSON, or timeout —
 * so callers can treat "" as "could not determine" without their own
 * try/catch.
 *
 * @returns {Promise<string>} latest version string, or "" if unknown
 */
function fetchLatestVersion() {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    // Real payload is ~1-2 KB; this is generous headroom against an
    // unbounded response body buffering before JSON.parse (issue #1931).
    const MAX_RESPONSE_BYTES = 65536;

    try {
      const req = https.get(
        "https://registry.npmjs.org/forgedock/latest",
        { timeout: 5000, headers: { Accept: "application/json" } },
        (res) => {
          if (res.statusCode !== 200) {
            res.resume();
            return done("");
          }
          let data = "";
          res.on("data", (chunk) => {
            if (settled) return;
            data += chunk;
            if (data.length > MAX_RESPONSE_BYTES) {
              res.destroy();
              done("");
            }
          });
          res.on("end", () => {
            try {
              const json = JSON.parse(data);
              done(typeof json.version === "string" ? json.version : "");
            } catch {
              done("");
            }
          });
          res.on("error", () => done(""));
        },
      );
      req.on("timeout", () => {
        req.destroy();
        done("");
      });
      req.on("error", () => done(""));
    } catch {
      done("");
    }
  });
}

/**
 * Fetch the release notes ("What's Changed" body + html_url) for a tagged
 * GitHub release, used to build the diff-aware changelog summary
 * (forge#1947) when a newer version is available in npm/npx mode.
 *
 * Mirrors fetchLatestVersion()'s defensive contract: resolves to `null`
 * (never rejects) on any failure — offline, DNS failure, non-200 response
 * (including 404 for an unpublished tag or 403 for rate-limiting), oversized
 * response body, malformed JSON, or timeout. Callers treat `null` as
 * "changelog unavailable" and skip the summary silently — this must never
 * block or fail the update itself.
 *
 * @param {string} owner
 * @param {string} repo
 * @param {string} tag - Release tag, e.g. "v1.1.9".
 * @returns {Promise<{body: string, html_url: string}|null>}
 */
function fetchGitHubReleaseNotes(owner, repo, tag) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    // Release bodies can be a few KB for a busy release — generous headroom
    // against an unbounded response body buffering before JSON.parse.
    const MAX_RESPONSE_BYTES = 262144;

    try {
      const req = https.get(
        `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/tags/${encodeURIComponent(tag)}`,
        {
          timeout: 5000,
          headers: {
            Accept: "application/vnd.github+json",
            "User-Agent": "forgedock-cli",
          },
        },
        (res) => {
          if (res.statusCode !== 200) {
            res.resume();
            return done(null);
          }
          let data = "";
          res.on("data", (chunk) => {
            if (settled) return;
            data += chunk;
            if (data.length > MAX_RESPONSE_BYTES) {
              res.destroy();
              done(null);
            }
          });
          res.on("end", () => {
            try {
              const json = JSON.parse(data);
              if (typeof json.body !== "string") return done(null);
              done({
                body: json.body,
                html_url: typeof json.html_url === "string" ? json.html_url : "",
              });
            } catch {
              done(null);
            }
          });
          res.on("error", () => done(null));
        },
      );
      req.on("timeout", () => {
        req.destroy();
        done(null);
      });
      req.on("error", () => done(null));
    } catch {
      done(null);
    }
  });
}

function splash(context = "") {
  const version = getVersion();
  process.stderr.write(renderLogo({ version, context }) + "\n");
}

// ---------------------------------------------------------------------------
// CLAUDE.md / AGENTS.md managed-block injection
// ---------------------------------------------------------------------------

/**
 * Marker strings that delimit the ForgeDock-managed block in CLAUDE.md / AGENTS.md.
 * Must be exact — used for both detection and regex anchoring.
 */
const CLAUDE_BLOCK_BEGIN = "<!-- BEGIN FORGEDOCK -->";
const CLAUDE_BLOCK_END = "<!-- END FORGEDOCK -->";

/**
 * Remove the ForgeDock managed block from a single file.
 * Strips only the marker-bounded section; all surrounding content is preserved.
 * No-ops if the file doesn't exist or contains no markers.
 *
 * Returns:
 *   'removed'     — block was found and removed
 *   'not-present' — no block in file (or file doesn't exist)
 *
 * @param {string} filePath - Absolute path to CLAUDE.md or AGENTS.md
 * @returns {'removed' | 'not-present'}
 */
function removeManagedBlock(filePath) {
  if (!existsSync(filePath)) return "not-present";

  const existing = readFileSync(filePath, "utf-8");
  const hasBegin = existing.includes(CLAUDE_BLOCK_BEGIN);
  const hasEnd = existing.includes(CLAUDE_BLOCK_END);

  if (!hasBegin && !hasEnd) return "not-present";

  let cleaned = existing;

  if (hasBegin && hasEnd) {
    const beginIdx = existing.indexOf(CLAUDE_BLOCK_BEGIN);
    const endIdx = existing.indexOf(CLAUDE_BLOCK_END);

    if (beginIdx < endIdx) {
      // Normal block — remove it
      cleaned = existing
        .replace(
          new RegExp(
            escapeRegExp(CLAUDE_BLOCK_BEGIN) +
              "[\\s\\S]*?" +
              escapeRegExp(CLAUDE_BLOCK_END),
          ),
          "",
        )
        .trimEnd();
    } else {
      // Reversed — strip both and content between
      cleaned = existing
        .replace(
          new RegExp(
            escapeRegExp(CLAUDE_BLOCK_END) +
              "[\\s\\S]*?" +
              escapeRegExp(CLAUDE_BLOCK_BEGIN),
          ),
          "",
        )
        .replace(new RegExp(escapeRegExp(CLAUDE_BLOCK_BEGIN), "g"), "")
        .replace(new RegExp(escapeRegExp(CLAUDE_BLOCK_END), "g"), "")
        .trimEnd();
    }
  } else {
    // Orphaned markers — strip them
    cleaned = cleaned
      .replace(new RegExp(escapeRegExp(CLAUDE_BLOCK_BEGIN), "g"), "")
      .replace(new RegExp(escapeRegExp(CLAUDE_BLOCK_END), "g"), "")
      .trimEnd();
  }

  if (cleaned === existing.trimEnd()) return "not-present";

  atomicWriteFile(filePath, cleaned.length > 0 ? cleaned + "\n" : "");
  return "removed";
}

/**
 * Escape a string for use inside a RegExp constructor.
 *
 * @param {string} str
 * @returns {string}
 */
function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// ---------------------------------------------------------------------------
// Shell profile FORGE_HOME removal
// ---------------------------------------------------------------------------

/**
 * The sentinel comment line legacy installs wrote immediately before the
 * `export FORGE_HOME=` line. The journey-based install no longer writes this
 * block — this constant is used by `uninstall` cleanup for legacy installs
 * that still have it in a shell profile. It is the reliable anchor for
 * removal — never present in organic shell profiles.
 */
const FORGE_HOME_COMMENT = "# ForgeDock — autonomous development pipeline";

/**
 * Remove the ForgeDock FORGE_HOME block from a single shell profile file.
 *
 * install() appends exactly this 2-line block (preceded by a blank line):
 *
 *   # ForgeDock — autonomous development pipeline
 *   export FORGE_HOME="<path>"
 *
 * This function strips that block (and any orphaned `export FORGE_HOME=...`
 * lines immediately following the comment, or any standalone
 * `export FORGE_HOME=...` lines that have no paired comment). All other
 * content is preserved.
 *
 * Uses an atomic write (tmp file + rename) to avoid partial writes.
 *
 * Returns:
 *   'removed'     — block was found and removed
 *   'not-present' — block not found in file (or file does not exist)
 *   'failed'      — write error (non-fatal; callers warn and continue)
 *
 * @param {string} profilePath - Absolute path to .bashrc or .zshrc
 * @returns {'removed' | 'not-present' | 'failed'}
 */
function removeForgeHomeFromProfile(profilePath) {
  if (!existsSync(profilePath)) return "not-present";

  let content;
  try {
    content = readFileSync(profilePath, "utf-8");
  } catch {
    return "failed";
  }

  if (!content.includes(FORGE_HOME_COMMENT) && !content.includes("export FORGE_HOME=")) {
    return "not-present";
  }

  // Step 1: Remove the 2-line ForgeDock block (comment + export) that
  // installs from older builds appended, preceded by an optional leading
  // blank line. The \r? handles profiles with CRLF line endings.
  // The value pattern (?:[^"\\]|\\.)*  matches a double-quoted shell string
  // that may contain backslash-escape sequences (e.g. \" or \\) written by
  // the old installer's shell escaping. The simpler [^"]* would stop
  // prematurely at the escaped-quote character inside \".
  let cleaned = content.replace(
    /\r?\n[ \t]*# ForgeDock — autonomous development pipeline\r?\nexport FORGE_HOME="(?:[^"\\]|\\.)*"\r?\n/g,
    "\n",
  );

  // Step 2: Remove any orphaned `export FORGE_HOME=...` lines that may
  // remain if the comment line was already manually deleted.
  cleaned = cleaned.replace(/^export FORGE_HOME=.*\r?\n/gm, "");

  // Step 3: Trim trailing blank lines introduced by the removal, but
  // preserve a single trailing newline if the original file had one.
  const hadTrailingNewline = content.endsWith("\n");
  cleaned = cleaned.replace(/\n{3,}/g, "\n\n").trimEnd();
  if (cleaned.length > 0 && hadTrailingNewline) {
    cleaned += "\n";
  }

  if (cleaned === content) return "not-present";

  const tmpPath = profilePath + ".forgedock.tmp";
  try {
    writeFileSync(tmpPath, cleaned, "utf-8");
    renameSync(tmpPath, profilePath);
  } catch {
    try {
      unlinkSync(tmpPath);
    } catch {
      /* already gone or never created */
    }
    return "failed";
  }

  return "removed";
}

/**
 * Enumerate pipeline-agent scripts in SCRIPTS_DIR that should be installed
 * to ~/.claude/scripts/. Only files present in PIPELINE_SCRIPTS are returned.
 * Subdirectories are not traversed — scripts/ is a flat directory.
 *
 * @param {string} dir - Absolute path to the scripts source directory.
 * @returns {Promise<string[]>} Sorted list of absolute file paths.
 */
async function findScriptFiles(dir) {
  const results = [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (err.code === "ENOENT") return results; // scripts/ dir absent — skip silently
    throw err;
  }
  for (const entry of entries) {
    if (entry.isFile() && PIPELINE_SCRIPTS.has(entry.name)) {
      results.push(join(dir, entry.name));
    }
  }
  return results.sort();
}

// ---------------------------------------------------------------------------
// Journey context + status screen + init flow (onboarding surface)
// ---------------------------------------------------------------------------

function ctx() {
  const c = makeCtx({ argv: flags });
  c.forgeHome = FORGE_HOME;
  c.home = HOME;
  c.includeExtras = flags.includes("--extras");
  // Detect installed Claude Code version for version-gated install paths (#1252).
  // Fail-open: null means version is unknown; callers must handle gracefully.
  c.claudeVersion = detectClaudeVersion();
  c.breakpoints = loadBreakpoints(FORGE_HOME);
  return c;
}

/**
 * Extract `project.owner`/`project.repo` and `branches.staging` from a
 * forge.yaml's raw text, using the same tolerant, no-YAML-parser regex style
 * as resolveLabelsRepo()/doctor's Check 4 (quoted or unquoted scalar, ignores
 * inline comments). Deliberately separate from resolveLabelsRepo() — that
 * function also consults a CLI `--repo` flag, which doesn't apply here.
 * @param {string} raw - forge.yaml file contents
 * @returns {{repo: string|null, staging: string|null}}
 */
function extractRepoAndStaging(raw) {
  const ownerMatch = raw.match(/^\s*owner:\s*["']?([^\s"'#]+)["']?/m);
  const repoMatch = raw.match(/^\s*repo:\s*["']?([^\s"'#]+)["']?/m);
  const stagingMatch = raw.match(/^\s*staging:\s*["']?([^\s"'#]+)["']?/m);
  return {
    repo: ownerMatch && repoMatch ? `${ownerMatch[1]}/${repoMatch[1]}` : null,
    staging: stagingMatch ? stagingMatch[1] : null,
  };
}

/**
 * Best-effort re-entry dashboard data (issue #1945): staging PR count and
 * engine in-flight/stalled counts. Every source is independently try/caught —
 * one failing (no gh auth, no forge.yaml, empty ~/.forge/runs) degrades that
 * row to "unknown"/"none" rather than blocking the others or crashing the
 * whole status screen. `engine-cli.mjs` is dynamically imported (matching the
 * existing `run-issue`/`resume-stalled` call sites in this file) so `status`
 * doesn't pay the engine module's load cost unless it's actually reachable.
 * @param {string} cwd
 * @returns {Promise<{repo: string|null, staging: string|null,
 *   prCount: number|null, engine: {total:number,inFlight:number,stalled:number}|null,
 *   lastRun: {issue:number,terminal:boolean,terminalReason:string|null}|null}>}
 */
async function gatherDashboardData(cwd) {
  const result = { repo: null, staging: null, prCount: null, engine: null, lastRun: null };

  const forgeYamlPath = join(cwd, "forge.yaml");
  if (existsSync(forgeYamlPath)) {
    try {
      const raw = readFileSync(forgeYamlPath, "utf-8");
      const { repo, staging } = extractRepoAndStaging(raw);
      result.repo = repo;
      result.staging = staging;
    } catch {
      // leave repo/staging null — dashboard rows degrade below
    }
  }

  let engineCli = null;
  try {
    engineCli = await import("./engine-cli.mjs");
  } catch {
    // engine module unavailable — engine/lastRun rows stay null
  }

  if (result.repo) {
    try {
      const args = ["pr", "list", "-R", result.repo, "--state", "open", "--json", "number"];
      if (result.staging) args.push("--base", result.staging);
      const out = execFileSync("gh", args, {
        stdio: ["ignore", "pipe", "ignore"],
        encoding: "utf-8",
        timeout: 10000,
      });
      result.prCount = JSON.parse(out).length;
    } catch {
      // gh not authenticated, not installed, or timed out — leave prCount null ("unknown")
    }
  }

  if (engineCli) {
    try {
      const io = engineCli.makeIo();
      result.engine = await engineCli.countEngineActivity(io, result.repo, Date.now());
    } catch {
      // leave engine null ("unknown")
    }
    try {
      result.lastRun = engineCli.lastLocalRun(engineCli.runDir());
    } catch {
      // leave lastRun null ("none")
    }
  }

  return result;
}

/**
 * #5167: unhealthy batches and recent launch refusals (or one batch's health with `--batch <id>`) under
 * `forgedock status`, read from the batch root. Any read failure prints nothing.
 */
async function batchHealthSection(c, batchId) {
  try {
    const [{ batchRoot }, { statusLines }] = await Promise.all([import("./lean/batch.mjs"), import("./lean/batch-health.mjs")]);
    const lines = statusLines(batchRoot(), batchId ? { batch: batchId } : {});
    if (lines.length) c.stdout.write(`  batch health\n${lines.map((l) => (batchId ? `  ${l}` : l)).join("\n")}\n\n`);
  } catch { /* status never fails on batch health */ }
}

/** #5465: issue-watch health; a dead watch is flagged and alerted once (events.webhook_url). */
async function watchHealthSection(c) {
  try {
    const [{ listWatches, alertDeadWatches, watchEnvWarnings }, { watchRoot }, { makeEventEmitter }, { readEvents }] = await Promise.all([import("./lean/issuewatch-parity.mjs"), import("./lean/issuewatch.mjs"), import("./engine/events.mjs"), import("./engine-cli.mjs")]);
    const rows = listWatches(watchRoot());
    if (!rows.length) return;
    await alertDeadWatches({ root: watchRoot(), emit: (type, data, ctx) => makeEventEmitter({ repo: ctx.repo, config: readEvents(c.cwd) }).emitEvent(type, data, ctx) });
    const envWarn = watchEnvWarnings(rows).map((l) => `    WARNING ${l}`); // #5529
    c.stdout.write(`  issue-watch\n${[...rows.map((w) => `    ${w.name} (${w.repo}): ${w.live.state === "dead" ? "DEAD" : w.live.state}${["dead", "exited"].includes(w.live.state) ? ` - ${w.live.reason}` : ""}`), ...envWarn].join("\n")}\n\n`);
  } catch { /* status never fails on watch health */ }
}

/** Compact status screen for configured/managed directories. */
/** #5174: the status `host` row: the host_overloaded line, else `load X.X/core ...`; null (rendered `unknown`) on any failure. */
async function hostLoadRow(cwd) {
  try {
    const [{ readAdmission }, { liveOverload, formatOverload, formatHostLoad }] = await Promise.all([import("./engine-cli.mjs"), import("./lean/hostload.mjs")]);
    const snap = liveOverload(readAdmission(cwd))();
    return formatOverload(snap) ?? formatHostLoad(snap);
  } catch { return null; }
}

async function statusScreen(c) {
  const state = resolveState(c.cwd);
  const mark = renderMark("compact", c.mode);
  const dim = (s) => (c.mode === "none" ? s : `\x1b[2m${s}\x1b[22m`);
  c.stdout.write("\n" + mark[0] + "\n");
  c.stdout.write(mark[1] + "  " + ember("FORGEDOCK", c.mode) + " " + dim("status") + "\n");
  c.stdout.write(mark[2] + "\n" + mark[3] + "\n");
  c.stdout.write("  " + dim(getLogoTagline("status")) + "\n\n");
  const configured = existsSync(join(c.cwd, "forge.yaml"));
  c.stdout.write(`  directory   ${state}\n`);
  c.stdout.write(`  forge.yaml  ${configured ? "present" : "missing"}\n`);
  const { targetDir: statusTargetDir } = detectInstallPaths();
  c.stdout.write(`  commands    ${existsSync(statusTargetDir) ? "installed at " + statusTargetDir : "not installed"}\n`);

  // Re-entry mini-dashboard (#1945) — only meaningful once the repo is
  // actually configured; an unconfigured/unmanaged directory has nothing to
  // report yet and would otherwise render a wall of "unknown" rows.
  if (configured && (state === "managed-active")) {
    const data = await gatherDashboardData(c.cwd);
    c.stdout.write("\n");
    c.stdout.write(
      `  staging PRs  ${data.prCount === null ? dim("unknown") : `${data.prCount} open${data.staging ? " → " + data.staging : ""}`}\n`,
    );
    c.stdout.write(
      `  engine       ${data.engine === null ? dim("unknown") : (data.engine.total === 0 ? "none in-flight" : `${data.engine.inFlight} in-flight, ${data.engine.stalled} stalled`)}\n`,
    );
    c.stdout.write(`  host         ${await hostLoadRow(c.cwd) ?? dim("unknown")}\n`); // #5174
    c.stdout.write(`  bot token    ${dim("not available — see docs/CONFIG.md (GitHub App Install)")}\n`);
    c.stdout.write(
      `  last run     ${data.lastRun === null ? dim("none") : `#${data.lastRun.issue} — ${data.lastRun.terminal ? (data.lastRun.terminalReason || "done") : "in progress"}`}\n`,
    );
  }

  if (state === "managed-optedout") {
    c.stdout.write(`\n  ForgeDock is disabled (opted out) here. Re-enable: npx forgedock enable\n`);
  } else if (state === "unmanaged") {
    c.stdout.write(`\n  ForgeDock is not active in this directory. Activate: npx forgedock enable\n`);
  } else if (!configured) {
    c.stdout.write(`\n  Generate config: npx forgedock init\n`);
  } else {
    c.stdout.write(`\n  Reconfigure: npx forgedock init · Refresh commands + hook: npx forgedock update\n`);
  }
  c.stdout.write("\n");
}

/**
 * `npx forgedock init` — detect + AI-enrich + review `forge.yaml`.
 *
 * AI enrichment backend selection (bin/init-enrich.mjs `resolveEnrichBackend`,
 * issue #2004): prefers a local, authenticated `claude` CLI when present,
 * otherwise falls back to the Anthropic API when ANTHROPIC_API_KEY is set,
 * otherwise skips enrichment.
 *
 * Repository setup (forge#4173): after detection, interactive runs with no
 * GitHub remote, no commits, or no `staging` branch are offered repo
 * creation, an initial push of `main`, and `staging` creation — see
 * journey.mjs setupRepo(). Non-TTY runs are unchanged.
 *
 * Env:
 *   FORGEDOCK_INIT_BACKEND   Override ("cli"|"api"|"none"|"auto"; default
 *                            "auto") — pins the enrichment backend instead of
 *                            the auto-detect ladder above (issue #2023).
 *                            Independent of FORGEDOCK_BACKEND, which controls
 *                            the separate `forgedock run` engine backend.
 */
/** #4590: append the tool-state deny-list (.forge-lean/, tool caches) to the repo's .gitignore; append-only, idempotent. */
function ensureToolStateIgnored(c) {
  try {
    const file = join(c.cwd, ".gitignore");
    const text = existsSync(file) ? readFileSync(file, "utf-8") : "";
    let next = false;
    try { next = Boolean(JSON.parse(readFileSync(join(c.cwd, "package.json"), "utf-8"))?.dependencies?.next); } catch { /* no package.json */ }
    const add = gitignoreAdditions(text, { next });
    if (!add.length) return;
    writeFileSync(file, `${text}${text && !text.endsWith("\n") ? "\n" : ""}# ForgeDock lane scratch and tool caches\n${add.join("\n")}\n`);
    c.stdout.write(`  .gitignore: added ${add.join(", ")}\n`);
  } catch { /* .gitignore is best effort */ }
}

/** #5421: install (or remove) the scheduled `gc --apply` timer from forge.yaml hygiene.schedule; silent when nothing is set. */
async function installHygieneSchedule(cwd, write = () => {}) {
  try {
    const gc = await import("./gc.mjs");
    const h = gc.readHygiene(cwd);
    const { installGcSchedule } = await import("./gc-schedule.mjs");
    const r = await installGcSchedule({ schedule: h.schedule, enabled: h.auto_gc, cwd });
    if (r.status !== "off") write(`  Hygiene schedule: ${r.status} (${r.kind}) ${r.detail}\n`);
    try { // #5987: daily introspect, filed only on an explicit orchestrate.slo.file_issues: true (the installer removes the entry otherwise)
      const [{ installIntrospectSchedule }, { parseSloConfig }, { parseForgeYaml }] = await Promise.all([import("./introspect-schedule.mjs"), import("./lean/slo.mjs"), import("./forge-utils.mjs")]);
      let fileIssues = false;
      try { fileIssues = parseSloConfig(parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))).fileIssues; } catch { fileIssues = false; }
      const i = await installIntrospectSchedule({ enabled: fileIssues, cwd });
      if (i.status !== "off") write(`  Introspect schedule: ${i.status} (${i.kind}) ${i.detail}\n`);
    } catch { /* advisory */ }
    return r;
  } catch { return null; }
}

async function initFlow(c) {
  const outputPath = join(c.cwd, "forge.yaml");
  if (flags.includes("--refresh-context")) {
    return refreshContextFlow({
      cwd: c.cwd,
      out: c.stdout,
      deps: { interactive: process.stdin.isTTY === true, confirm, backup: (p) => backupForgeYaml(p, "refresh-context"), write: atomicWriteFile },
    });
  }
  const hasExisting = existsSync(outputPath);
  if (hasExisting && process.stdin.isTTY !== true) {
    const dim = (s) => (c.mode === "none" ? s : `\x1b[2m${s}\x1b[22m`);
    c.stdout.write("\n  forge.yaml already exists — non-interactive run, aborting to protect it.\n");
    c.stdout.write("  " + dim("Run interactively (or delete forge.yaml) to regenerate.") + "\n");
    return 1;
  }

  // Restore the #578 overwrite-confirmation gate for the --minimal/--manual
  // escape hatches (forge#1850): these branches previously went straight to
  // backupExisting() + write with ZERO on-screen warning in TTY mode — worse
  // than the default review() flow below, which at least shows an
  // "Overwrite Mode" banner. The default flow's own gate lives in
  // journey.mjs review() (ctx.confirmFn).
  if (hasExisting && (flags.includes("--minimal") || flags.includes("--manual"))) {
    const confirmed = await confirm(
      "forge.yaml already exists. Overwrite it? A backup will be created.",
      false,
    );
    if (!confirmed) {
      c.stdout.write("\n  Overwrite cancelled — forge.yaml left untouched.\n");
      return 1;
    }
  }

  if (flags.includes("--minimal")) {
    // Staging semantics preserved (#1148): detection → minimal template with
    // only the three required sections. No review screen — this is the
    // power-user escape hatch for a ~20-line forge.yaml.
    const { draft, description } = await setupAfterRead(c, await read(c));
    // Hard-fail on unresolved identity placeholders when overwriting an
    // existing config (forge#1850 spec item 4) — never destroy a working
    // forge.yaml in favor of one that can't address a repo.
    if ((draft.project.owner.value === "your-github-org" || draft.project.repo.value === "your-repo-name")) {
      c.stdout.write("\n  Could not determine the GitHub owner/repo for this project.\n");
      c.stdout.write("  Run this inside the target git repository, or use interactive init (npx forgedock init) to edit those fields.\n");
      return 1;
    }
    const backup = backupForgeYaml(outputPath, "init (minimal)");
    if (backup) c.stdout.write(`  Backed up: forge.yaml → ${backup.backupName}\n`);
    const content = buildMinimalForgeYaml({
      projectName: draft.project.name.value,
      owner: draft.project.owner.value,
      repo: draft.project.repo.value,
      description: description.value,
      root: draft.paths.root.value,
      worktreeBase: draft.paths.worktreeBase.value,
      defaultBranch: draft.branches.default.value,
      stagingBranch: draft.branches.staging.value,
      sandboxes: draft.meta?.sandboxes, // #5450: commented verify.sandboxes proposal
      ciTiers: draft.meta?.ciTiers, // #6373: commented ci.tiers proposal
      outcomeLoop: draft.meta?.outcomeLoop, // #6645: commented outcome-loop proposal
    });
    atomicWriteFile(outputPath, content);
    ensureToolStateIgnored(c);
    await installHygieneSchedule(c.cwd, (m) => c.stdout.write(m));
    celebrate(c, { written: true, todoCount: 0, isMinimal: true });
    await maybeOfferDemo(c);
    return 0;
  }

  if (flags.includes("--manual")) {
    // Manual escape hatch: plain prompts, detection values as defaults.
    const { draft, description } = await setupAfterRead(c, await read(c));
    const v = {
      owner: await input("GitHub owner", draft.project.owner.value),
      repo: await input("Repository", draft.project.repo.value),
      name: await input("Project name", draft.project.name.value),
      description: await input("Description", description.value),
      root: await input("Repo root", draft.paths.root.value),
      worktreeBase: await input("Worktree base", draft.paths.worktreeBase.value),
      defaultBranch: await input("Default branch", draft.branches.default.value),
      stagingBranch: await input("Staging branch", draft.branches.staging.value),
    };
    // Checked on the FINAL accepted values (post-prompt), not the draft —
    // the user may have typed over a placeholder default.
    if ((v.owner === "your-github-org" || v.repo === "your-repo-name")) {
      c.stdout.write("\n  Could not determine the GitHub owner/repo for this project.\n");
      c.stdout.write("  Enter real values, or run this inside the target git repository.\n");
      return 1;
    }
    const backup = backupForgeYaml(outputPath, "init");
    if (backup) c.stdout.write(`  Backed up: forge.yaml → ${backup.backupName}\n`);
    const lowKeys = manualLowConfidenceKeys(draft, description, v);
    const { todoCount } = writeForgeYaml(v, lowKeys, outputPath);
    ensureToolStateIgnored(c);
    celebrate(c, { written: true, todoCount });
    await maybeOfferDemo(c);
    return 0;
  }
  const { draft, description } = await setupAfterRead(c, await read(c));
  const reviewed = await review(c, draft, description);
  if (!reviewed.aborted) ensureToolStateIgnored(c);
  if (!reviewed.aborted) celebrate(c, reviewed);
  if (!reviewed.aborted) await maybeOfferDemo(c);
  return reviewed.aborted ? 1 : 0;
}

async function uninstall() {
  console.log("");
  console.log(`${BOLD}ForgeDock${RESET} — Removing pipeline commands`);
  console.log("");

  const { targetDir, scriptsTargetDir, manifestPath } = detectInstallPaths();
  console.log(`  Mode: global (${CLAUDE_DIR_LABEL})`);
  console.log(`  ${dim(getLogoTagline("uninstall"))}`);
  console.log("");

  const files = await findMarkdownFiles(COMMANDS_DIR);
  let removed = 0;

  // Ownership manifest for copy-installed commands (Windows without Developer
  // Mode, or a symlink→copy fallback from a previous run). Loaded up front:
  // manifest-tracked copies are removed via the manifest loop below; the
  // content-match branch in the main loop only covers copies written by older
  // installs that predate the manifest.
  let manifest = null;
  try {
    manifest = JSON.parse(await readFile(manifestPath, "utf-8"));
  } catch {
    manifest = null;
  }
  const manifestFiles =
    manifest && manifest.files && typeof manifest.files === "object"
      ? manifest.files
      : {};

  for (const file of files) {
    const rel = relative(COMMANDS_DIR, file);
    const target = join(targetDir, rel);

    try {
      const stats = await lstat(target);
      if (stats.isSymbolicLink()) {
        const current = await readlink(target);
        if (isOwnedLinkTarget(current, file, "commands", rel)) {
          await unlink(target);
          console.log(`  ${RED}Removed${RESET}: ${rel}`);
          removed++;
        }
      } else if (
        stats.isFile() &&
        !manifestFiles[rel] &&
        readFileSync(file, "utf-8") === readFileSync(target, "utf-8")
      ) {
        // Regular file installed by an older copy-mode build (no manifest
        // entry) — content matches the source, so it is ours to remove.
        await unlink(target);
        console.log(`  ${RED}Removed${RESET}: ${rel}`);
        removed++;
      }
    } catch (err) {
      if (err.code !== "ENOENT") {
        console.error(
          `  ${RED}Error${RESET}: Cannot access ${rel} — ${err.code ?? err.message}`,
        );
        throw err;
      }
      // Doesn't exist — nothing to do
    }
  }

  // Remove copy-installed commands tracked in the ownership manifest. These
  // are regular files, not symlinks, so the symlink branch above never touches
  // them — the manifest is the only record of ForgeDock's ownership over them.
  const manifestRels = Object.keys(manifestFiles);
  for (const rel of manifestRels) {
    const target = join(targetDir, rel);
    try {
      const stats = await lstat(target);
      if (stats.isFile() && !stats.isSymbolicLink()) {
        await unlink(target);
        console.log(`  ${RED}Removed${RESET}: ${rel} ${YELLOW}(copied)${RESET}`);
        removed++;
      }
    } catch (err) {
      if (err.code !== "ENOENT") {
        console.error(
          `  ${RED}Error${RESET}: Cannot access ${rel} — ${err.code ?? err.message}`,
        );
        throw err;
      }
      // Already gone — nothing to do
    }
  }
  if (manifest && manifestRels.length > 0) {
    manifest.files = {};
    try {
      await mkdir(dirname(manifestPath), { recursive: true });
      await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf-8");
    } catch {
      // Best-effort — a failed manifest write is non-fatal
    }
  }

  console.log("");
  console.log(`Done. Removed: ${removed} commands.`);
  console.log("");

  // Remove scripts installed by ForgeDock from the detected scripts target dir
  const scriptFiles = await findScriptFiles(SCRIPTS_DIR);
  let scriptsRemoved = 0;

  for (const file of scriptFiles) {
    const rel = relative(SCRIPTS_DIR, file);
    const target = join(scriptsTargetDir, rel);

    try {
      const stats = await lstat(target);
      if (stats.isSymbolicLink()) {
        const current = await readlink(target);
        if (isOwnedLinkTarget(current, file, "scripts", rel)) {
          await unlink(target);
          console.log(`  ${RED}Removed${RESET}: scripts/${rel}`);
          scriptsRemoved++;
        }
      } else if (
        readFileSync(file, "utf-8") === readFileSync(target, "utf-8")
      ) {
        // Regular file installed by ForgeDock in copy mode — content matches.
        await unlink(target);
        console.log(`  ${RED}Removed${RESET}: scripts/${rel}`);
        scriptsRemoved++;
      }
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
      // Doesn't exist — nothing to do
    }
  }

  if (scriptFiles.length > 0) {
    console.log("");
    console.log(`Done. Removed: ${scriptsRemoved} scripts.`);
    console.log("");
  }

  // Remove the SessionStart hook from ~/.claude/settings.json via the
  // hardened settings-hook module (never writes through malformed JSON).
  const settingsJsonPath = CLAUDE_SETTINGS_PATH;
  const { status: hookRemoveResult } = removeSessionStartHook(settingsJsonPath);
  if (hookRemoveResult === "removed") {
    console.log(
      `  ${GREEN}✔${RESET}  Removed SessionStart hook from ${CYAN}${CLAUDE_DIR_LABEL}/settings.json${RESET}`,
    );
  } else if (hookRemoveResult === "absent") {
    console.log(
      `  ✔  SessionStart hook already absent from ${CLAUDE_DIR_LABEL}/settings.json`,
    );
  } else {
    console.log(
      `  ${YELLOW}⚠${RESET}  Could not update ${CLAUDE_DIR_LABEL}/settings.json — remove the hook manually.`,
    );
  }

  // Remove enforcement hooks (#1250): PreToolUse, SubagentStop interactive
  // engine adapter, and SubagentStop annotation verifier.
  const { status: preToolUseRemoveResult } = removePreToolUseHook(settingsJsonPath);
  if (preToolUseRemoveResult === "removed") {
    console.log(`  ${GREEN}✔${RESET}  Removed PreToolUse enforcement hook from ${CYAN}${CLAUDE_DIR_LABEL}/settings.json${RESET}`);
  } else if (preToolUseRemoveResult !== "absent") {
    console.log(`  ${YELLOW}⚠${RESET}  Could not remove PreToolUse hook — check ${CYAN}${CLAUDE_DIR_LABEL}/settings.json${RESET} manually.`);
  }
  const { status: subagentStopRemoveResult } = removeSubagentStopHook(settingsJsonPath);
  if (subagentStopRemoveResult === "removed") {
    console.log(`  ${GREEN}✔${RESET}  Removed SubagentStop hook from ${CYAN}${CLAUDE_DIR_LABEL}/settings.json${RESET}`);
  }
  const { status: subagentStopEnforceRemoveResult } = removeSubagentStopEnforceHook(settingsJsonPath);
  if (subagentStopEnforceRemoveResult === "removed") {
    console.log(`  ${GREEN}✔${RESET}  Removed SubagentStop enforcement hook from ${CYAN}${CLAUDE_DIR_LABEL}/settings.json${RESET}`);
  } else if (subagentStopEnforceRemoveResult !== "absent") {
    console.log(`  ${YELLOW}⚠${RESET}  Could not remove SubagentStop enforcement hook — check ${CYAN}${CLAUDE_DIR_LABEL}/settings.json${RESET} manually.`);
  }
  console.log("");

  // Remove ForgeDock managed block from CLAUDE.md and AGENTS.md (if present).
  // The journey install no longer writes these, but installs from older builds
  // did — uninstall stays responsible for cleaning them up.
  const uninstallCwd = process.cwd();
  const claudeMdPath = join(uninstallCwd, "CLAUDE.md");
  const agentsMdPath = join(uninstallCwd, "AGENTS.md");

  const claudeRemoveResult = removeManagedBlock(claudeMdPath);
  if (claudeRemoveResult === "removed") {
    console.log(
      `  ${GREEN}✔${RESET}  Removed ForgeDock pipeline rules from ${CYAN}CLAUDE.md${RESET}`,
    );
  } else {
    console.log(`  ✔  No ForgeDock block in CLAUDE.md — nothing to remove`);
  }

  if (existsSync(agentsMdPath)) {
    const agentsRemoveResult = removeManagedBlock(agentsMdPath);
    if (agentsRemoveResult === "removed") {
      console.log(
        `  ${GREEN}✔${RESET}  Removed ForgeDock pipeline rules from ${CYAN}AGENTS.md${RESET}`,
      );
    } else {
      console.log(`  ✔  No ForgeDock block in AGENTS.md — nothing to remove`);
    }
  }
  console.log("");

  // Remove FORGE_HOME export from shell profiles (.bashrc, .zshrc) — written
  // by installs from older builds; harmless no-op when absent.
  for (const profileName of [".bashrc", ".zshrc"]) {
    const profilePath = join(HOME, profileName);
    const profileResult = removeForgeHomeFromProfile(profilePath);
    if (profileResult === "removed") {
      console.log(
        `  ${GREEN}✔${RESET}  Removed FORGE_HOME export from ${CYAN}~/${profileName}${RESET}`,
      );
    } else if (profileResult === "not-present") {
      console.log(`  ✔  No FORGE_HOME entry in ~/${profileName} — nothing to remove`);
    } else {
      console.log(
        `  ${YELLOW}⚠${RESET}  Could not update ~/${profileName} — remove the FORGE_HOME export manually.`,
      );
    }
  }
  // Windows keeps FORGE_HOME in the user environment, which the profile cleanup above never sees (#5796).
  if (process.platform === "win32") {
    const userValue = readUserForgeHomeWin();
    if (!userValue) {
      console.log(`  ✔  No FORGE_HOME in the Windows user environment — nothing to remove`);
    } else if (clearUserForgeHomeWin()) {
      console.log(`  ${GREEN}✔${RESET}  Removed FORGE_HOME (${CYAN}${userValue}${RESET}) from the Windows user environment`);
    } else {
      console.log(`  ${YELLOW}⚠${RESET}  Could not remove FORGE_HOME from the Windows user environment — run: [Environment]::SetEnvironmentVariable('FORGE_HOME', $null, 'User')`);
    }
  }
  console.log("");

  // Remove .forgedock marker file from cwd (created by `npx forgedock enable`)
  const markerPath = join(uninstallCwd, ".forgedock");
  if (existsSync(markerPath)) {
    try {
      unlinkSync(markerPath);
      console.log(
        `  ${GREEN}✔${RESET}  Removed ${CYAN}.forgedock${RESET} marker from ${CYAN}${uninstallCwd}${RESET}`,
      );
    } catch {
      console.log(
        `  ${YELLOW}⚠${RESET}  Could not remove .forgedock marker — remove it manually: ${markerPath}`,
      );
    }
  } else {
    console.log(`  ✔  No .forgedock marker in current directory — nothing to remove`);
  }
  console.log("");

  // Clean up registry nudgeSeen entry for cwd (written by the session-start hook)
  try {
    await clearNudgeSeen(uninstallCwd);
    console.log(
      `  ${GREEN}✔${RESET}  Cleaned registry entries for ${CYAN}${uninstallCwd}${RESET}`,
    );
  } catch {
    // Non-fatal — registry is best-effort
    console.log(
      `  ${YELLOW}⚠${RESET}  Could not clean registry entries — safe to ignore.`,
    );
  }
  console.log("");

  // Startup splash plugin + the local marketplace setup added (#5312).
  for (const line of uninstallSplash({ home: HOME }).lines) console.log(`  ${GREEN}✔${RESET}  ${line}`);

  console.log(`${GREEN}ForgeDock uninstalled.${RESET} No residue remains from this directory.`);
  console.log(`  Re-install at any time with: ${CYAN}npx forgedock${RESET}`);
  console.log("");
}

// Reinstall = relink commands + re-register the hook + refresh an already
// installed OpenCode adapter. Never the full journey: update must not reach
// read/review, which could overwrite a curated forge.yaml (and re-runs AI
// enrichment on every update). Also idempotent, so it's the repair path for a
// configured repo whose symlinks, hook registration, or managed OpenCode files
// got out of sync.
async function refreshManagedOpenCodeAdapter() {
  try {
    const { getOpenCodeAdapterStatus, installOpenCodeAdapter } = await import("./opencode-adapter.mjs");
    const status = await getOpenCodeAdapterStatus({ home: HOME, env: process.env });
    if (!status.installed) return;

    // npm/npx payloads must be persisted before the generated adapter points at
    // them; git-clone installs are already stable and persistHome returns them
    // unchanged.
    const persisted = await persistHome(ctx());
    const adapterForgeHome = persisted.forgeHome || FORGE_HOME;
    if (adapterForgeHome === FORGE_HOME && isEphemeralCachePath(FORGE_HOME)) {
      console.log(
        `  ${YELLOW}OpenCode adapter refresh skipped: the current ForgeDock payload is ephemeral.${RESET}`,
      );
      return;
    }

    const result = await installOpenCodeAdapter({
      forgeHome: adapterForgeHome,
      home: HOME,
      env: process.env,
      includeExtras: status.manifest?.includeExtras === true,
    });
    console.log(
      `  ${GREEN}Refreshed managed OpenCode adapter (${result.commandCount} commands, ${result.skillCount} skills).${RESET}`,
    );
    for (const warning of result.migration.warnings) {
      console.log(`  ${YELLOW}OpenCode adapter warning: ${warning}${RESET}`);
    }
  } catch (error) {
    // OpenCode refresh is best-effort, matching the existing update/relink
    // behavior: a permissions or ownership problem must not block Claude users.
    console.log(
      `  ${YELLOW}Could not refresh the managed OpenCode adapter: ${error?.message || String(error)}${RESET}`,
    );
  }
}

async function relinkAndHint() {
  const c = ctx();
  const forged = await forge(c);
  // Refresh the install receipt (#1946) — relinkAndHint() is called from
  // BOTH update() branches (the git-clone fast-forward path and the npm
  // version-check path), so wiring it here covers "refreshed after every
  // successful update" without duplicating the call at each branch. Note:
  // this is NOT reached by install's already-managed-active short-circuit
  // (that path is also used by managed-active install) — see the
  // writeInstallReceipt() JSDoc in journey.mjs for the full picture.
  await writeInstallReceipt(c, { forged });
  await refreshManagedOpenCodeAdapter();
  if (!existsSync(join(c.cwd, "forge.yaml"))) {
    const dim = (s) => (c.mode === "none" ? s : `\x1b[2m${s}\x1b[22m`);
    c.stdout.write("  " + dim("Configure this repo: npx forgedock init") + "\n");
  }
}

/**
 * Print a condensed, diff-aware changelog summary after a successful
 * git-clone-mode fast-forward update (forge#1947).
 *
 * Sourced entirely from local git history — no network call needed here,
 * since the git-clone install already has the full commit range available.
 * Reads old/new package.json versions from the before/after commits, diffs
 * `commands/` + `bin/engine/` for added/updated/removed files, scans commit
 * subjects for breaking-change markers, and derives a compare-URL from the
 * `origin` remote (omitted if the remote isn't a recognizable GitHub URL).
 *
 * Best-effort and read-only: any failure (git command error, JSON parse
 * error, unparseable remote) is swallowed silently so it can never block or
 * fail the update itself — the caller has already printed "Updated to
 * latest." by the time this runs.
 *
 * All git subprocess calls use execFileSync with an argument array (never a
 * template-literal string passed to execSync) — see forge#1703/forge#413:
 * interpolating a variable into an execSync string spawns `/bin/sh -c` and
 * shell-parses it.
 *
 * @param {string} before - HEAD SHA before the merge.
 * @param {string} after - HEAD SHA after the merge.
 */
function printGitCloneChangelogSummary(before, after) {
  try {
    let fromVersion = "";
    try {
      const beforePkgRaw = execFileSync("git", ["show", `${before}:package.json`], {
        cwd: FORGE_HOME,
        encoding: "utf-8",
      });
      fromVersion = JSON.parse(beforePkgRaw).version || "";
    } catch {
      // package.json may not have existed at `before` (fresh install range)
      // or failed to parse — the summary still works without a from-version.
    }
    const toVersion = getVersion();

    const diffOutput = execFileSync(
      "git",
      ["diff", "--name-status", before, after, "--", "commands/", "bin/engine/"],
      { cwd: FORGE_HOME, encoding: "utf-8" },
    );
    const { commandsAdded, commandsUpdated, commandsRemoved, engineChanged } =
      classifyCommandChanges(parseNameStatusDiff(diffOutput));

    const subjectsOutput = execFileSync(
      "git",
      ["log", "--pretty=%s", `${before}..${after}`],
      { cwd: FORGE_HOME, encoding: "utf-8" },
    );
    const breakingCount = countBreakingCommits(subjectsOutput.split(/\r?\n/));

    let compareUrl;
    try {
      const remoteUrl = execFileSync("git", ["remote", "get-url", "origin"], {
        cwd: FORGE_HOME,
        encoding: "utf-8",
      }).trim();
      const ownerRepo = parseGitHubOwnerRepo(remoteUrl);
      if (ownerRepo && fromVersion && toVersion) {
        compareUrl = `https://github.com/${ownerRepo.owner}/${ownerRepo.repo}/compare/v${fromVersion}...v${toVersion}`;
      }
    } catch {
      // No `origin` remote, or an unparseable/non-GitHub URL — the summary
      // still prints, just without a compare link.
    }

    const summary = formatUpdateChangelogSummary({
      fromVersion,
      toVersion,
      commandsAdded,
      commandsUpdated,
      commandsRemoved,
      engineChanged,
      breakingCount,
      compareUrl,
    });
    for (const line of summary.split("\n")) {
      console.log(`  ${dim(line)}`);
    }
  } catch {
    // Changelog summary is best-effort only — never block or fail the
    // update itself over a diff/parse error.
  }
}

/**
 * Best-effort fetch + print of a diff-aware changelog summary when a newer
 * version is available in npm/npx mode (forge#1947).
 *
 * npm/npx mode never runs the actual update itself (the user is told to run
 * `npx forgedock@latest`), so there is no local before/after diff to source
 * from. Instead, this fetches the newest published GitHub release's notes
 * (hardcoded canonical repo — npm-installed forgedock always originates
 * there, there is no local git remote to inspect) and condenses its
 * auto-generated "What's Changed" bullet list into conventional-commit-type
 * counts.
 *
 * Any failure (network down, rate-limited, unpublished tag) resolves to
 * `null` from fetchGitHubReleaseNotes() and is silently skipped — the
 * existing "New version available" message has already been printed by the
 * caller regardless.
 *
 * @param {string} localVersion
 * @param {string} latestVersion
 */
async function printVersionAvailableChangelog(localVersion, latestVersion) {
  try {
    const notes = await fetchGitHubReleaseNotes(
      "RapierCraftStudios",
      "ForgeDock",
      `v${latestVersion}`,
    );
    if (!notes) return;

    const { counts, breakingCount } = classifyConventionalCommitLines(notes.body);
    const summary = formatVersionAvailableSummary({
      currentVersion: localVersion,
      latestVersion,
      typeCounts: counts,
      breakingCount,
      releaseUrl: notes.html_url,
    });
    for (const line of summary.split("\n")) {
      console.log(`  ${dim(line)}`);
    }
  } catch {
    // Best-effort only — a failure here must never block the update advice
    // already printed by the caller.
  }
}

/**
 * Resolve the absolute path npm's global install tree would use for a
 * `forgedock` package, i.e. `{npm root -g}/forgedock`. Shared by
 * `isGlobalNpmInstall()` and `findSeparateGlobalInstall()` (forge#2273) so
 * the `npm root -g` shell-out and path-join logic exists in exactly one
 * place instead of being duplicated across both callers.
 *
 * Fails closed (returns null) on any error, timeout, or empty `npm root -g`
 * output — callers treat null identically to their pre-existing "detection
 * inconclusive" fallback (isGlobalNpmInstall: false; findSeparateGlobalInstall: null).
 *
 * @returns {string|null} absolute path to `{globalRoot}/forgedock`, or null
 */
function resolveGlobalNpmForgedockDir() {
  try {
    const globalRoot = execSync("npm root -g", {
      encoding: "utf-8",
      stdio: ["pipe", "pipe", "pipe"],
      timeout: 5000,
    }).trim();
    if (!globalRoot) return null;
    return resolve(join(globalRoot, "forgedock"));
  } catch {
    return null;
  }
}

/**
 * Compare two already-`resolve()`d absolute paths for equality or containment
 * (child equals parent, or sits strictly under it). On case-insensitive
 * filesystems (win32/darwin) the same physical directory can resolve with
 * differing letter casing (drive letter, path segments), so both operands are
 * lowercased before comparing there; on Linux the comparison stays
 * case-sensitive byte-for-byte (forge#2668). On the case-insensitive branch
 * both operands are also Unicode-normalized to NFC: macOS APFS/HFS+ enumerate
 * filenames NFD-normalized while CLI args/env vars typically arrive NFC, and
 * `resolve()` preserves the input form — so without normalization two paths
 * for the same physical directory containing accented characters can compare
 * unequal (forge#2674). NFC is idempotent for pure-ASCII and pre-composed
 * paths, so ASCII behavior is unchanged; win32 normalizes harmlessly. The
 * `+ sep` boundary keeps `/foo-bar` from matching parent `/foo`. Callers pass
 * paths that are already resolved — this helper deliberately does not
 * re-resolve.
 *
 * Known limitation: `caseInsensitive` is gated on `process.platform`, an
 * OS-level constant, not on the actual case-sensitivity of the volume
 * FORGE_HOME/the npm global root live on. This is the correct assumption for
 * the default filesystem format on each OS (NTFS on win32, APFS/HFS+ on
 * darwin), but a volume explicitly formatted case-sensitive (e.g. opt-in
 * case-sensitive APFS) would still be case-folded here, and two distinct
 * directories differing only by case could be treated as equal. This is an
 * accepted approximation, not a probe of real volume semantics — both call
 * sites (`isGlobalNpmInstall`, `findSeparateGlobalInstall`) already fail
 * closed / stay advisory-only, so a false match here degrades to their
 * pre-existing "detection inconclusive" behavior rather than causing any
 * destructive or incorrect action (forge#2675). Probing the actual volume
 * (e.g. an `existsSync` case-twist check) is deliberately not done — the
 * added complexity and syscall aren't warranted for a purely advisory path.
 *
 * @param {string} child - resolved absolute path being tested
 * @param {string} parent - resolved absolute path of the candidate ancestor
 * @returns {boolean}
 */
function samePathOrUnder(child, parent) {
  const caseInsensitive =
    process.platform === "win32" || process.platform === "darwin";
  const fold = (p) => (caseInsensitive ? p.normalize("NFC").toLowerCase() : p);
  const a = fold(child);
  const b = fold(parent);
  return a === b || a.startsWith(b + sep);
}

/**
 * Detect whether FORGE_HOME resolves inside npm's global install tree, i.e.
 * this process is running as a globally-installed `forgedock` package (not
 * an ephemeral npx/dlx cache extraction). Used by update()'s npm-mode branch
 * (forge#2133) to decide whether a newer published version can be installed
 * in place with `npm install -g forgedock@latest`, versus the npx-cache case
 * where there is nothing durable to reinstall over.
 *
 * Resolution: `resolveGlobalNpmForgedockDir()` (forge#2273) reports where npm's
 * global install tree would place a `forgedock` package; if FORGE_HOME sits
 * under that path, this is a global install. Fails closed (returns false) on
 * any error — the pre-existing advisory-only behavior is always a safe
 * fallback when detection is inconclusive.
 *
 * @returns {boolean}
 */
function isGlobalNpmInstall() {
  const globalPkgDir = resolveGlobalNpmForgedockDir();
  if (!globalPkgDir) return false;
  const home = resolve(FORGE_HOME);
  return samePathOrUnder(home, globalPkgDir);
}

/**
 * Detect a separate global npm install of `forgedock` that is NOT the
 * `FORGE_HOME` this process resolved to (forge#2220). This is the classic
 * `npx`-shadowing scenario: running `npx forgedock update` from inside a
 * ForgeDock git clone resolves `FORGE_HOME` to the clone (because the clone
 * itself is the `forgedock` package on disk), so the git-clone update path
 * runs and updates the checkout — while a genuinely separate global npm
 * install elsewhere on disk is silently left untouched.
 *
 * Resolution mirrors `isGlobalNpmInstall()` via the shared
 * `resolveGlobalNpmForgedockDir()` helper (forge#2273): if a `forgedock`
 * package exists at the resolved global path AND it is a different path than
 * the current `FORGE_HOME`, a separate global install exists. Fails closed
 * (returns null) on any error or timeout — this is an advisory notice only
 * and must never block or alter the update itself.
 *
 * @returns {string|null} absolute path to the separate global install, or null
 */
function findSeparateGlobalInstall() {
  const globalPkgDir = resolveGlobalNpmForgedockDir();
  if (!globalPkgDir) return null;
  const home = resolve(FORGE_HOME);
  if (samePathOrUnder(home, globalPkgDir)) {
    // Current FORGE_HOME already IS the global install — nothing separate.
    return null;
  }
  return existsSync(globalPkgDir) ? globalPkgDir : null;
}

/**
 * Maximum number of additional self-update re-exec attempts allowed after the
 * first (i.e. up to MAX_SELF_UPDATE_ATTEMPTS + 1 total `npm install -g`
 * attempts across the parent process and its re-exec'd children). Guards
 * against unbounded recursion when `npm install -g` reports success but the
 * resolved version never actually advances (stale registry mirror/proxy,
 * cache issue, mismatched FORGE_HOME resolution) — see forge#2158.
 */
const MAX_SELF_UPDATE_ATTEMPTS = 1;

/**
 * Strict semver-shape check for a version string before it is interpolated
 * into a shell-invoked command (see forge#2180). Intentionally narrow —
 * digits-dot-digits-dot-digits with an optional `-prerelease`/`+build`
 * suffix restricted to `[0-9A-Za-z.-]` — so it accepts every real value
 * `fetchLatestVersion()` can return from the npm registry's `version` field,
 * while rejecting anything containing shell metacharacters
 * (`; | & $ \` ( ) < > " ' \n` etc.) that `shell: true` would otherwise
 * hand straight to cmd.exe/`/bin/sh`.
 *
 * The regex above is fully anchored (`^...$`) but its quantifiers (`\d+`,
 * `[0-9A-Za-z.-]+`) are unbounded, so shape validity alone does not bound
 * string *length* — a pathologically long value could still match. This
 * is defense-in-depth only (see forge#2195): the character-class
 * restriction already rules out shell metacharacters at any length, and
 * `fetchLatestVersion()`'s 65536-byte HTTP response cap already bounds
 * `version` in practice. The explicit length cap below rejects oversized
 * input before the regex ever runs, closing the gap outright rather than
 * relying on an upstream cap this function has no visibility into.
 *
 * @param {string} version
 * @returns {boolean}
 */
function isValidSemverShape(version) {
  const MAX_VERSION_LENGTH = 100;
  return (
    typeof version === "string" &&
    version.length <= MAX_VERSION_LENGTH &&
    /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)
  );
}

/**
 * Install the newer published version globally via `npm install -g
 * forgedock@{version}`, then re-exec this same file path (which npm has just
 * overwritten with the new package's contents) so the rest of update()'s
 * persist/relink phase runs against the *new* payload instead of the stale
 * in-memory one (forge#2133 — previously the advisory-only branch would
 * persist/relink from whatever was already resolved, silently downgrading
 * a newer persisted ~/.forge/ or leaving the global install stuck on the
 * old version indefinitely).
 *
 * Depth guard (forge#2158): the re-exec'd child process could, in principle,
 * observe the same "newer version available" condition again (e.g. a stale
 * registry mirror/proxy reports success without the resolved version ever
 * advancing) and recurse indefinitely, each cycle blocking up to ~125s. The
 * attempt count is propagated across the re-exec via the
 * `FORGEDOCK_SELF_UPDATE_ATTEMPT` environment variable (parent process env is
 * never mutated — the counter is only passed to the spawned child's own
 * environment). Once `MAX_SELF_UPDATE_ATTEMPTS` is reached, this function
 * fails loudly with an actionable message and returns `false` instead of
 * attempting another install/re-exec cycle.
 *
 * Fail-open: any error during install or re-exec falls back to the
 * pre-existing advisory message — the caller must treat a `false` return as
 * "could not self-update, printed manual instructions instead."
 *
 * Windows note (forge#2180): `npm` is a `.cmd` batch launcher on Windows, and
 * Node's `execFileSync`/`spawnSync` cannot invoke `.cmd`/`.bat` files without
 * `shell: true` (nodejs/node#3675) — confirmed empirically on a real Windows
 * 11 machine: `execFileSync("npm", [...])` ENOENTs, and even the exact
 * `npm.cmd` filename EINVALs, without a shell. `shell: true` is required
 * here so the install actually runs on Windows. Because that widens the
 * command line to shell interpretation, `version` — sourced from an
 * unauthenticated `https://registry.npmjs.org` response in
 * `fetchLatestVersion()` — is validated against a strict semver shape
 * (`isValidSemverShape`) before it is ever interpolated into the command,
 * closing the injection surface `shell: true` would otherwise open (see the
 * repo-wide execSync→execFileSync shell-injection hardening precedent in
 * forge#1703/forge#413).
 *
 * @param {string} version - target version to install (e.g. "1.2.0")
 * @returns {boolean} true if re-exec was launched (process will exit before
 *   returning in the success path); false if self-update failed, was capped
 *   by the depth guard, and the caller should fall back to advisory-only
 *   behavior.
 */
function selfUpdateGlobalInstall(version) {
  // Math.max(0, ...) clamps out negative values: `Number.parseInt(x, 10) || 0`
  // only substitutes 0 for NaN/0/"" — a negative numeric string (e.g. a
  // corrupted or manually-set FORGEDOCK_SELF_UPDATE_ATTEMPT="-1") is truthy
  // and passes through unclamped, which would let a negative attempt count
  // stay perpetually below MAX_SELF_UPDATE_ATTEMPTS. Defense-in-depth only —
  // no known path sets this env var to a negative value today. (forge#2168)
  const attempt = Math.max(
    0,
    Number.parseInt(process.env.FORGEDOCK_SELF_UPDATE_ATTEMPT, 10) || 0,
  );

  // `attempt` counts completed installs so far (0 = no installs yet). The
  // guard must allow MAX_SELF_UPDATE_ATTEMPTS + 1 total installs (see the
  // doc comment above this function) — i.e. it should only trip once
  // `attempt` has already reached that total, not one call early. Using
  // `>=` here tripped after only 1 install instead of the documented 2
  // (forge#2203 — the retry this guard exists to allow never actually ran).
  if (attempt > MAX_SELF_UPDATE_ATTEMPTS) {
    console.log(
      `  ${YELLOW}Self-update did not converge after ${attempt} attempt(s) — the installed version may not be advancing (stale registry mirror/cache?).${RESET}`,
    );
    console.log(
      `  Run ${CYAN}npm install -g forgedock@latest${RESET} manually, then ${CYAN}npx forgedock update${RESET} again.`,
    );
    return false;
  }

  // Validate before this value ever reaches the shell-invoked install below
  // (forge#2180) — fail open to the same advisory message a failed install
  // would print, rather than throwing or passing an unvalidated string to
  // `shell: true`.
  if (!isValidSemverShape(version)) {
    console.log(
      `  ${YELLOW}Self-update aborted: received an unexpected version string ("${version}").${RESET}`,
    );
    console.log(
      `  Run ${CYAN}npm install -g forgedock@latest${RESET} manually, then ${CYAN}npx forgedock update${RESET} again.`,
    );
    return false;
  }

  try {
    console.log(`  Installing ${CYAN}forgedock@${version}${RESET} globally...`);
    // shell: true is required to resolve npm.cmd on Windows (see the
    // Windows note in this function's doc comment, forge#2180). `version`
    // is validated as strict semver above before this point.
    execFileSync("npm", ["install", "-g", `forgedock@${version}`], {
      stdio: "inherit",
      timeout: 120000,
      shell: true,
    });
  } catch (err) {
    console.log(
      `  ${YELLOW}Global self-update failed: ${err && err.message ? err.message : String(err)}${RESET}`,
    );
    console.log(
      `  Run ${CYAN}npm install -g forgedock@latest${RESET} manually, then ${CYAN}npx forgedock update${RESET} again.`,
    );
    return false;
  }

  console.log(
    `  ${GREEN}Installed v${version}.${RESET} Re-running update to finish persist/relink...`,
  );
  try {
    const result = spawnSync(process.execPath, [__filename, "update"], {
      stdio: "inherit",
      env: {
        ...process.env,
        FORGEDOCK_SELF_UPDATE_ATTEMPT: String(attempt + 1),
      },
    });
    // `result.signal` is set (non-null) when the re-exec'd child was
    // terminated by a signal (e.g. SIGTERM/SIGKILL) rather than exiting
    // cleanly — in that case `result.status` is `null`, and
    // `result.status ?? 0` would silently collapse a killed child into a
    // reported "success" (exit 0). Exit non-zero explicitly for the
    // signal-killed case; the non-signaled path is unchanged. (forge#2159)
    process.exit(result.signal ? 1 : (result.status ?? 0));
    // Unreachable — process.exit() above terminates the process. Present
    // only to satisfy linters expecting a return on every path.
    return true;
  } catch (err) {
    console.log(
      `  ${YELLOW}Could not re-run update after install: ${err && err.message ? err.message : String(err)}${RESET}`,
    );
    console.log(`  Run ${CYAN}npx forgedock update${RESET} again manually.`);
    return false;
  }
}

/** #4545: after an update, push the new code + lane image to pool agents (no-op without a pool router config). */
async function upgradePoolAgents() {
  const { upgradeAgentsAfterUpdate } = await import("./pool/version.mjs");
  await upgradeAgentsAfterUpdate({ warn: (m) => console.log(`  ${YELLOW}${m}${RESET}`) });
}

async function update() {
  console.log("");
  console.log(`${BOLD}ForgeDock${RESET} — Checking for updates`);
  console.log("");

  console.log(`  ${dim(getLogoTagline("update"))}`);

  // Check if installed via npm (no .git directory) or via git clone
  const gitDir = join(FORGE_HOME, ".git");
  if (existsSync(gitDir)) {
    // forge#2220 — state the actual install being updated. Printing this
    // only after the git-dir check (rather than an unconditional "global"
    // line before it) is the fix: a clone resolved via npx-shadowing was
    // previously reported as "Mode: global (~/.claude)", which reads as
    // "your global install was updated" when in fact only this checkout was.
    console.log(`  Mode: git clone at ${CYAN}${FORGE_HOME}${RESET}`);
    const separateGlobalInstall = findSeparateGlobalInstall();
    if (separateGlobalInstall) {
      console.log(
        `  ${YELLOW}Note: this command resolves to the git clone above. Your global npm install at ${separateGlobalInstall} is NOT touched.${RESET}`,
      );
      console.log(
        `  ${YELLOW}Run 'npm update -g forgedock', or 'npx forgedock update' from outside a clone, to update it.${RESET}`,
      );
    }
    try {
      const branch = getGitBranch();
      const branchLabel = branch || "unknown branch";
      console.log(`  Source: ${formatSourceIdentity(branch)}`);

      if (branch !== "main") {
        // Dirty-tree guard: refuse to move HEAD in this clone if there are
        // uncommitted TRACKED changes. Untracked files are intentionally
        // excluded (--untracked-files=no) so a clean checkout with stray
        // scratch/log files does not spuriously block the update.
        const porcelain = execFileSync(
          "git",
          ["status", "--porcelain", "--untracked-files=no"],
          { cwd: FORGE_HOME, encoding: "utf-8" },
        ).trim();
        if (porcelain) {
          console.log(
            `  ${YELLOW}Working tree has uncommitted changes on branch ${branchLabel} — skipping git-based update.${RESET}`,
          );

          // forge#2460 — distinguish "developing on this checkout" from a
          // dirty git-clone install elsewhere with unrelated changes. The
          // former (npx-shadowing: FORGE_HOME resolves to the directory the
          // user is physically running the CLI from) has a git-independent
          // fallback available — relinkAndHint() only copies commands/hooks
          // off disk, it never touches git state, so it's safe to run on a
          // dirty tree. HEAD is still never moved in either case.
          const cwdResolved = resolve(process.cwd());
          const forgeHomeResolved = resolve(FORGE_HOME);
          const isSourceRepoSelf = samePathOrUnder(
            cwdResolved,
            forgeHomeResolved,
          );

          if (isSourceRepoSelf) {
            console.log(
              `  ${YELLOW}This looks like the ForgeDock source repo itself — syncing commands/hooks from the working tree instead (HEAD was NOT moved).${RESET}`,
            );
            // forge#2493 — relinkAndHint() is wrapped in its own try/catch
            // here so a failure inside it (forge()/writeInstallReceipt()
            // disk-write errors) doesn't fall through to the outer catch
            // below, which prints a fast-forward/merge message that would be
            // actively wrong for this path — no fast-forward or merge is
            // ever attempted when isSourceRepoSelf is true.
            try {
              await relinkAndHint();
            } catch (relinkErr) {
              console.log(
                `  ${YELLOW}Could not sync commands/hooks from the working tree: ${relinkErr.message}${RESET}`,
              );
            }
            console.log(
              `  To pull the latest published release instead: ${CYAN}npm install -g forgedock@latest && npx forgedock doctor --fix${RESET}`,
            );
          } else {
            console.log(
              `  ${YELLOW}Commit or stash your changes before updating, or run from a clean clone. HEAD was NOT moved.${RESET}`,
            );
          }
          return;
        }

        console.log(
          `  ${YELLOW}Source checkout is on ${branchLabel}, not main; skipping update to preserve this source.${RESET}`,
        );
        console.log(
          `  Run 'npx forgedock update' from a main-branch checkout (or use 'npx forgedock@latest') to refresh ForgeDock.`,
        );
        return;
      }

      const before = execSync("git rev-parse HEAD", {
        cwd: FORGE_HOME,
        encoding: "utf-8",
      }).trim();
      execSync("git fetch origin main --quiet", { cwd: FORGE_HOME });
      execSync("git merge --ff-only origin/main --quiet", {
        cwd: FORGE_HOME,
      });
      const after = execSync("git rev-parse HEAD", {
        cwd: FORGE_HOME,
        encoding: "utf-8",
      }).trim();

      if (before === after) {
        console.log(`  Already up to date.`);
      } else {
        console.log(`  ${GREEN}Updated to latest.${RESET}`);
        printGitCloneChangelogSummary(before, after);
      }
      await relinkAndHint();
      await upgradePoolAgents();
    } catch (err) {
      console.log(
        `  ${YELLOW}Cannot fast-forward — local changes exist. Skipping.${RESET}`,
      );
    }
  } else {
    // npm/npx install (no .git dir in FORGE_HOME) — most commonly the npx
    // cache path (`npx forgedock`), which was never globally installed, so
    // "npm update -g forgedock" is a no-op. Check the actual published
    // version instead and give advice that reflects the real install model.
    //
    // forge#2220 — state the actual resolved install kind + path up front,
    // computed once and reused below, so the mode line can never drift from
    // the branch actually taken (isGlobalNpmInstall() is also consulted
    // later to decide whether to self-update in place).
    const globalInstall = isGlobalNpmInstall();
    console.log(
      globalInstall
        ? `  Mode: global npm install at ${CYAN}${FORGE_HOME}${RESET}`
        : `  Mode: npx (ad-hoc, not installed) — resolved from ${CYAN}${FORGE_HOME}${RESET}`,
    );

    const localVersion = getVersion();
    const latestVersion = await fetchLatestVersion();

    if (!latestVersion) {
      console.log(
        `  ${YELLOW}Could not check npm for the latest version.${RESET} To force a refresh: ${CYAN}npx forgedock@latest${RESET}`,
      );
    } else if (!localVersion) {
      console.log(
        `  Latest published version is ${CYAN}v${latestVersion}${RESET}. To update: ${CYAN}npx forgedock@latest${RESET}`,
      );
    } else if (compareVersions(latestVersion, localVersion) > 0) {
      console.log(
        `  ${GREEN}New version available: v${latestVersion}${RESET} (you have v${localVersion}).`,
      );
      await printVersionAvailableChangelog(localVersion, latestVersion);

      // forge#2133 — a global npm install can actually be upgraded in place;
      // do that instead of only printing an advisory (which previously left
      // global installs stuck on whatever version was first installed,
      // since every subsequent `npx forgedock update` re-resolves the same
      // stale global binary). selfUpdateGlobalInstall() re-execs and exits
      // the process on success, so anything after this block only runs when
      // self-update wasn't attempted or failed.
      if (globalInstall) {
        selfUpdateGlobalInstall(latestVersion);
        // selfUpdateGlobalInstall() only returns (rather than exiting the
        // process) when the install or re-exec failed — it already printed
        // manual-recovery instructions, so fall through to the persist
        // refresh below using the still-stale local payload (fail-open,
        // matches pre-existing behavior for this failure case).
      } else {
        console.log(`  Run ${CYAN}npx forgedock@latest${RESET} to fetch it.`);
      }
    } else {
      console.log(`  Already up to date (v${localVersion}).`);
    }

    // Refresh the persisted ~/.forge/ copy from the currently-resolved
    // package (forge#1943). The version-check above is advisory only — it
    // tells the user to re-run npx forgedock@latest but never touched disk.
    // This actually copies whatever payload FORGE_HOME resolves to right now
    // (the just-fetched npx package on `npx forgedock@latest update`, or
    // whatever was already resolved on a plain `npx forgedock update`) into
    // ~/.forge/, so the persisted copy doesn't go stale between full
    // install/init runs. Skipped as a no-op for git-clone installs (handled
    // by the `if (existsSync(gitDir))` branch above — this code path only
    // runs for npm/npx installs). Fail-open: any error here must never block
    // relinkAndHint() below.
    try {
      const persisted = await persistHome(ctx());
      if (!persisted.skipped) {
        await setPersistedHomeState({
          path: persisted.forgeHome,
          version: persisted.version,
        });
        if (persisted.migrated) {
          console.log(`  ${GREEN}Refreshed ~/.forge/${RESET} (v${persisted.version || "unknown"}).`);
        }
      }
    } catch {
      // Best-effort — persisted-home refresh must never block the update.
    }

    await relinkAndHint();
    await upgradePoolAgents();
  }
  console.log("");
}

// ---------------------------------------------------------------------------
// Labels Bootstrap — idempotently create/update all ForgeDock-managed labels
// ---------------------------------------------------------------------------

/**
 * Resolve the target repo for the labels command.
 *
 * Priority order:
 *   1. --repo <owner/repo> passed on the CLI
 *   2. forge.yaml → project.owner + project.repo in the current working directory
 *   3. Returns null if neither is available (caller prints an error)
 *
 * @param {string[]} subArgs - CLI args after "labels [setup]"
 * @returns {string|null} "owner/repo" string or null
 */
function resolveLabelsRepo(subArgs) {
  // 1. Explicit --repo flag
  const repoFlagIdx = subArgs.indexOf("--repo");
  if (repoFlagIdx !== -1 && subArgs[repoFlagIdx + 1]) {
    return subArgs[repoFlagIdx + 1];
  }

  // 2. forge.yaml in cwd
  const forgeYamlPath = join(process.cwd(), "forge.yaml");
  if (existsSync(forgeYamlPath)) {
    try {
      const raw = readFileSync(forgeYamlPath, "utf-8");
      const ownerMatch = raw.match(/^\s*owner:\s*["']?([^\s"'#]+)["']?/m);
      const repoMatch = raw.match(/^\s*repo:\s*["']?([^\s"'#]+)["']?/m);
      if (ownerMatch && repoMatch) {
        return `${ownerMatch[1]}/${repoMatch[1]}`;
      }
    } catch {
      // fall through
    }
  }

  return null;
}

/** Fixed colors for well-known domain labels (forge#4174); anything else gets DOMAIN_LABEL_DEFAULT_COLOR. */
const DOMAIN_LABEL_COLORS = {
  frontend: "1D76DB",
  backend: "0E8A16",
  infra: "5319E7",
  design: "D4C5F9",
  "legal-gated": "B60205",
};
const DOMAIN_LABEL_DEFAULT_COLOR = "EDEDED";

/**
 * Parse a `--domain a,b,c` value into domain-label entries (forge#4174).
 * Names are trimmed and deduped (first occurrence wins). An empty name, a name
 * over 50 characters (GitHub's label-name limit), or a missing value is an
 * error — the caller exits before any gh call.
 *
 * @param {string|undefined} raw - the value after --domain
 * @returns {{ labels?: Array<{name: string, color: string, description: string}>, error?: string }}
 */
function buildDomainLabels(raw) {
  if (raw === undefined || raw.startsWith("--")) return { error: "--domain needs a comma-separated list, e.g. --domain frontend,backend" };
  const seen = new Set();
  const labels = [];
  for (const part of raw.split(",")) {
    const name = part.trim();
    if (!name) return { error: `--domain contains an empty label name: "${raw}"` };
    if (name.length > 50) return { error: `--domain label name exceeds 50 characters: "${name}"` };
    if (seen.has(name)) continue;
    seen.add(name);
    labels.push({
      name,
      color: DOMAIN_LABEL_COLORS[name] ?? DOMAIN_LABEL_DEFAULT_COLOR,
      description: `Domain: ${name}. Managed by ForgeDock.`,
    });
  }
  return { labels };
}

/**
 * Idempotently create or update all ForgeDock-managed labels on a GitHub repo.
 *
 * Reads the canonical manifest from bin/labels.json (co-located with this
 * script). For each label entry, calls:
 *
 *   gh label create <name> --color <hex> --description <desc> --force --repo <repo>
 *
 * --force makes the call idempotent: it creates the label if absent, or updates
 * its color and description if it already exists. Safe to re-run at any time.
 *
 * Optional per-repo domain labels (forge#4174) are appended after the
 * manifest — see buildDomainLabels(). They are never part of bin/labels.json,
 * so doctor's required-label check ignores them.
 *
 * @param {string} repo - "owner/repo" string
 * @param {Array<{name: string, color: string, description: string}>} [domainLabels]
 * @returns {{ created: number, failed: string[] }}
 */
async function labelsSetup(repo, domainLabels = []) {
  const manifestPath = join(__dirname, "labels.json");

  if (!existsSync(manifestPath)) {
    console.log(`${RED}Label manifest not found: ${manifestPath}${RESET}`);
    process.exit(1);
  }

  /** @type {Array<{name: string, color: string, description: string}>} */
  let labels;
  try {
    labels = JSON.parse(readFileSync(manifestPath, "utf-8"));
  } catch (err) {
    console.log(`${RED}Failed to parse labels.json: ${err.message}${RESET}`);
    process.exit(1);
  }
  const manifestNames = new Set(labels.map((l) => l.name));
  labels = labels.concat(domainLabels.filter((l) => !manifestNames.has(l.name)));

  console.log("");
  console.log(`${BOLD}ForgeDock Label Bootstrap${RESET}`);
  console.log(`  Repository: ${cyan(repo)}`);
  console.log(`  Labels:     ${labels.length} managed labels`);
  console.log("");

  const bar = createProgressBar(labels.length, {
    label: "  Bootstrapping labels...",
  });

  let created = 0;
  const failed = [];

  for (const { name, color, description } of labels) {
    bar.tick(1, dim(name));
    try {
      execFileSync(
        "gh",
        [
          "label",
          "create",
          name,
          "--color",
          color,
          "--description",
          description,
          "--force",
          "--repo",
          repo,
        ],
        { stdio: ["pipe", "pipe", "pipe"] },
      );
      created++;
    } catch {
      failed.push(name);
      // Continue — don't abort the whole bootstrap for one failure
    }
  }

  bar.done(
    failed.length === 0
      ? `${green("✔")} Bootstrapped ${created}/${labels.length} labels on ${cyan(repo)}`
      : `${yellow("⚠")} Bootstrapped ${created}/${labels.length} labels — ${failed.length} failed`,
  );

  if (failed.length > 0) {
    console.log("");
    console.log(`  ${RED}Failed labels:${RESET}`);
    for (const name of failed) {
      console.log(`    ${dim("•")} ${name}`);
    }
    console.log(
      `\n  Run ${cyan("gh auth status")} to verify GitHub authentication.`,
    );
  }

  console.log("");
  return { created, failed };
}

/**
 * Run installation health checks and report pass/fail for each.
 *
 * Checks (in order):
 *   1.  Command symlinks — TARGET_DIR entries point to correct COMMANDS_DIR files
 *   2.  gh CLI installed and authenticated
 *   3.  git configured (user.name + user.email)
 *   4.  forge.yaml exists and has required keys
 *   5.  SessionStart hook registered in ~/.claude/settings.json (or $CLAUDE_CONFIG_DIR)
 *   6.  CLAUDE.md legacy managed block (cwd) — informational only; the
 *       journey install never injects one, session context comes from the
 *       SessionStart hook
 *   7.  Required workflow labels exist on the GitHub repo (needs forge.yaml + gh auth)
 *   8.  FORGE_HOME environment variable — informational only; not required
 *       by the journey install
 *   9.  Playwright MCP registered in ~/.claude/mcp_servers.json (advisory warn — required for /qa-sweep)
 *   10. yq installed (hard dependency for forge.yaml parsing)
 *   11. Claude Code installed and version compatible (advisory warn if not on PATH)
 *   12. GitHub App / bot token status — informational only; reports that
 *       pipeline gh calls use the active `gh auth` context (personal token
 *       unless the operator has manually configured a bot token). Installing
 *       the GitHub App alone does not create a bot token (see forge#1890).
 *
 * `--fix` (fix=true): auto-applies remediation for checks with a safe,
 * deterministic, no-input-needed fix — Command symlinks (1), SessionStart
 * hook registration (5), SessionStart hook script path integrity (5c),
 * CLAUDE.md legacy block (6), and GitHub workflow labels (7). Checks that
 * require user interaction (gh auth login, git identity, forge.yaml init,
 * yq/Claude Code installs, Playwright MCP registration) are always
 * report-only — `--fix` never touches them. See forge#1944.
 *
 * Returns 0 if all checks pass (warnings allowed), 1 if any hard check fails.
 * @param {boolean} [fix] - When true, auto-apply deterministic remediations.
 */
// Internal/legacy doctor warnings, shown only with `doctor --verbose` (#5302).
const INTERNAL_WARNINGS = new Set([
  "FORGE_HOME env var", "Playwright MCP", "Version-gated features", "CLAUDE.md legacy block",
  "Resource hygiene", "Persisted toolset home (~/.forge)",
]);

async function doctor(fix = false, verbose = false) {
  console.log("");
  console.log(`${BOLD}ForgeDock Doctor${RESET} — Installation Health Check`);
  console.log("");

  const { targetDir: TARGET_DIR } = detectInstallPaths();
  const isGitCloneInstall = existsSync(join(FORGE_HOME, ".git"));
  const sourceBranch = isGitCloneInstall ? getGitBranch() : null;
  console.log(
    isGitCloneInstall
      ? `  Mode: git clone at ${CYAN}${FORGE_HOME}${RESET}`
      : `  Mode: global (${CLAUDE_DIR_LABEL})`,
  );
  console.log(`  Source: ${formatSourceIdentity(sourceBranch)}`);
  console.log("");

  let failures = 0;
  let warnings = 0;

  /**
   * Print a pass line.
   * @param {string} label
   * @param {string} [detail]
   */
  function pass(label, detail) {
    const suffix = detail ? `  ${detail}` : "";
    console.log(`  ${GREEN}✔${RESET}  ${label}${suffix}`);
  }

  /**
   * Print a fail line with a remediation hint.
   * @param {string} label
   * @param {string} hint
   */
  function fail(label, hint) {
    failures++;
    console.log(`  ${RED}✗${RESET}  ${BOLD}${label}${RESET}`);
    console.log(`       Fix: ${hint}`);
  }

  /**
   * Print a warning line (informational, does not count as failure).
   * @param {string} label
   * @param {string} hint
   */
  function warn(label, hint) {
    if (!verbose && (INTERNAL_WARNINGS.has(label) || label.startsWith("Restarts:"))) return;
    warnings++;
    console.log(`  ${YELLOW}⚠${RESET}  ${label}`);
    console.log(`       Note: ${hint}`);
  }

  /**
   * Print a "fixed" line — distinct from pass/fail/warn — for a check that
   * failed or warned on first detection but was successfully auto-remediated
   * during this run. Does not count toward failures/warnings.
   * @param {string} label
   * @param {string} [detail]
   */
  let fixesApplied = 0;
  function fixed(label, detail) {
    fixesApplied++;
    const suffix = detail ? `  ${detail}` : "";
    console.log(`  ${CYAN}↻${RESET}  ${BOLD}${label}${RESET}${suffix}`);
  }

  const settingsPath = CLAUDE_SETTINGS_PATH;

  /**
   * Detect whether the registered SessionStart hook entry (if any) points at
   * a script path that no longer exists on disk — the same detection Check 5c
   * reports on. Shared with runInstallRepairOnce() below: forge()'s
   * installSessionStartHook() treats ANY existing ForgeDock-marked entry as
   * "already registered" regardless of whether its script path still
   * resolves, so a dangling entry must be explicitly cleared before forge()
   * will register a fresh one. (forge#1895)
   * @returns {{state: 'ok'|'foreign'|'no-entry'|'unparseable'|'dangling'|'error', path: (string|null), command?: string, ephemeral?: boolean, error: (string|null)}}
   */
  function detectSessionStartHookPath() {
    try {
      const settings = readClaudeSettings();
      const sessionStartEntries = Array.isArray(settings?.hooks?.SessionStart)
        ? settings.hooks.SessionStart
        : [];

      let hookCommand = null;
      outer: for (const entry of sessionStartEntries) {
        if (!entry || typeof entry !== "object") continue;
        const hooks = Array.isArray(entry.hooks) ? entry.hooks : [];
        for (const h of hooks) {
          if (h && typeof h.command === "string" && isForgeSessionStartHook(h.command)) {
            hookCommand = h.command;
            break outer;
          }
        }
      }

      if (!hookCommand) return { state: "no-entry", path: null, error: null };

      const pathMatch = hookCommand.match(/node\s+"([^"]+)"/);
      const hookScriptPath = pathMatch ? pathMatch[1] : null;
      if (!hookScriptPath) {
        return { state: "unparseable", path: null, command: hookCommand, error: null };
      }
      if (existsSync(hookScriptPath)) {
        // Exists, but may belong to an old checkout rather than the active install (#5796).
        const tree = hookScriptTree({ scriptPath: hookScriptPath, sourceDir: FORGE_HOME, persistedHome: join(HOME, ".forge") });
        return { state: tree === "foreign" ? "foreign" : "ok", path: hookScriptPath, error: null };
      }
      return {
        state: "dangling",
        path: hookScriptPath,
        ephemeral: isEphemeralCachePath(hookScriptPath),
        error: null,
      };
    } catch (err) {
      return { state: "error", path: null, error: err.message };
    }
  }

  /**
   * Shared repair primitive for Checks 1 (command symlinks), 5 (SessionStart
   * hook registration), and 5c (SessionStart hook script path integrity).
   * Memoized so it only runs once per `doctor --fix` invocation even though
   * more than one check can trigger it.
   *
   * Reuses forge() (bin/journey.mjs) verbatim — the same repair path already
   * used by `npx forgedock update` (see relinkAndHint()) — rather than
   * duplicating symlink/copy-mode or hook-registration logic here.
   *
   * NOTE: `installRepairRan` only memoizes whether the repair primitive
   * itself has executed during this invocation — it is a cross-check flag
   * by necessity (any of the three checks below can trigger it, and it must
   * not re-run for the other two). It must NOT be read by an individual
   * check to decide whether THAT check was fixed — a check that was already
   * healthy before a sibling check triggered repair would incorrectly
   * report "repaired" too. Each check below tracks its own pre-repair
   * broken state in a local `*WasBroken` variable for that decision instead.
   * (forge#1975)
   */
  let installRepairRan = false;
  async function runInstallRepairOnce() {
    if (installRepairRan) return;
    installRepairRan = true;
    console.log(`  ${CYAN}↻${RESET}  Repairing command links + SessionStart hook...`);
    try {
      const staleHook = detectSessionStartHookPath();
      if (staleHook.state === "dangling" || staleHook.state === "foreign") {
        removeSessionStartHook(settingsPath);
      }
      await forge(ctx());
    } catch (err) {
      console.log(`  ${RED}Repair failed:${RESET} ${err.message}`);
    }
  }

  // ── Check 1: Command symlinks ──────────────────────────────────────────────
  {
    async function detectCommandFiles() {
      let symlinkOk = true;
      let checked = 0;
      let broken = 0;
      const brokenLinks = [];

      try {
        // Collect installable .md files from COMMANDS_DIR using the same tier filter
        // applied by forge() / findMarkdownFiles() — doctor() must validate the filtered
        // install surface, not the raw directory walk, or it would report false failures
        // for 'internal' specs that were deliberately excluded from the install.
        const sourceFiles = await findMarkdownFiles(COMMANDS_DIR);

        for (const src of sourceFiles) {
          const rel = relative(COMMANDS_DIR, src);
          const tgt = join(TARGET_DIR, rel);
          checked++;
          try {
            const lstats = await lstat(tgt);
            if (lstats.isSymbolicLink()) {
              const dest = await readlink(tgt);
              if (dest !== src && !isOwnedLinkTarget(dest, src, "commands", rel)) {
                broken++;
                brokenLinks.push(rel);
                symlinkOk = false;
              } else if (dest !== src && readFileSync(tgt, "utf-8") !== readFileSync(src, "utf-8")) {
                // Linked into the persisted ~/.forge home: valid only while
                // that copy matches the package source (#4962).
                broken++;
                brokenLinks.push(`${rel} (stale ~/.forge copy)`);
                symlinkOk = false;
              } else {
                try {
                  // readlink() only validates the stored target. Opening the
                  // link also catches platform-specific traversal failures.
                  readFileSync(tgt);
                } catch {
                  broken++;
                  brokenLinks.push(`${rel} (unreadable — link resolves but cannot be traversed)`);
                  symlinkOk = false;
                }
              }
            } else {
              // Regular file — copy-mode install (Windows without Developer Mode).
              // forge() falls back to copyFile() on EPERM/EACCES, so a regular
              // file is valid as long as its content matches the source. <!-- Added: forge#1174 -->
              try {
                const srcContent = readFileSync(src, "utf-8");
                const tgtContent = readFileSync(tgt, "utf-8");
                if (srcContent !== tgtContent) {
                  broken++;
                  brokenLinks.push(`${rel} (stale copy)`);
                  symlinkOk = false;
                }
                // else: content matches — valid copy-mode install, not broken
              } catch {
                // Could not read one of the files — treat as broken.
                broken++;
                brokenLinks.push(`${rel} (unreadable)`);
                symlinkOk = false;
              }
            }
          } catch {
            // File missing
            broken++;
            brokenLinks.push(`${rel} (missing)`);
            symlinkOk = false;
          }
        }

        return { ok: symlinkOk, checked, broken, brokenLinks, error: null };
      } catch (err) {
        return { ok: false, checked, broken, brokenLinks, error: err.message };
      }
    }

    let cmdFiles = await detectCommandFiles();
    let cmdFilesWasBroken = false;
    if (!cmdFiles.error && !cmdFiles.ok && fix) {
      cmdFilesWasBroken = true;
      await runInstallRepairOnce();
      cmdFiles = await detectCommandFiles();
    }

    if (cmdFiles.error) {
      fail("Command files", `Could not read commands directory: ${cmdFiles.error}`);
    } else if (cmdFiles.ok) {
      if (fix && cmdFilesWasBroken) {
        fixed("Command files", `${cmdFiles.checked} files installed (repaired)`);
      } else {
        pass("Command files", `${cmdFiles.checked} files installed`);
      }
    } else {
      fail(
        "Command files",
        `Run: npx forgedock doctor --fix  (or: npx forgedock install)  (${cmdFiles.broken}/${cmdFiles.checked} broken: ${cmdFiles.brokenLinks.slice(0, 3).join(", ")}${cmdFiles.brokenLinks.length > 3 ? "…" : ""})`,
      );
    }
  }

  // ── Check 2: prerequisites (Node, git, Claude Code, gh, yq) ───────────────
  // The same list setup runs (prereqs.mjs, #5302); --fix offers to install what can be installed, with consent.
  let ghAvailable = false;
  {
    const quietExec = (cmd, args) => execFileSync(cmd, args, { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"], timeout: 10000 }).trim();
    const probe = () => checkPrereqs({ exec: quietExec, nodeVersion: process.versions.node, claudeDir: GLOBAL_CLAUDE_DIR });
    let results = probe();
    if (fix && (await offerInstall(results.filter((r) => r.auto), { confirmFn: confirm, write: (t) => process.stdout.write(t) })).length > 0) {
      fixesApplied++;
      results = probe();
    }
    for (const r of results) {
      if (r.ok) pass(r.label, r.detail);
      else fail(r.label, `${r.detail}. ${(r.fix ?? []).join("  or  ")}`.trim());
    }
    ghAvailable = results.find((r) => r.id === "gh")?.ok === true;
  }

  // ── Check 3: git configured ────────────────────────────────────────────────
  {
    let gitName = "";
    let gitEmail = "";
    try {
      gitName = execSync("git config --global user.name", {
        stdio: ["ignore", "pipe", "ignore"],
        encoding: "utf-8",
      }).trim();
    } catch {
      /* not set */
    }
    try {
      gitEmail = execSync("git config --global user.email", {
        stdio: ["ignore", "pipe", "ignore"],
        encoding: "utf-8",
      }).trim();
    } catch {
      /* not set */
    }

    if (gitName && gitEmail) {
      pass("git config", `user.name="${gitName}", user.email="${gitEmail}"`);
    } else {
      const missing = [
        !gitName && "user.name",
        !gitEmail && "user.email",
      ].filter(Boolean).join(", ");
      fail(
        "git config",
        `Run: git config --global user.name "Your Name"  and  git config --global user.email "you@example.com"  (missing: ${missing})`,
      );
    }
  }

  // ── Check 4: forge.yaml exists + has required keys ─────────────────────────
  let forgeOwner = null;
  let forgeRepo = null;
  {
    const forgeYamlPath = join(process.cwd(), "forge.yaml");
    if (!existsSync(forgeYamlPath)) {
      warn(
        "forge.yaml",
        "No forge.yaml in current directory. Run: npx forgedock init",
      );
    } else {
      let content = "";
      try {
        content = readFileSync(forgeYamlPath, "utf-8");
      } catch (err) {
        fail("forge.yaml", `Cannot read forge.yaml: ${err.message}`);
      }

      if (content) {
        const hasProject = /^project:/m.test(content);
        const hasPaths = /^paths:/m.test(content);
        const hasBranches = /^branches:/m.test(content);
        const missing = [
          !hasProject && "project",
          !hasPaths && "paths",
          !hasBranches && "branches",
        ].filter(Boolean);

        if (missing.length === 0) {
          pass("forge.yaml", "exists with required keys");
          // Extract owner and repo for the label check (simple regex, no YAML
          // parser needed). Anchored on the quoted value only (not "rest of
          // line must be blank") so a trailing `# TODO(forgedock:...)`
          // comment — exactly what a placeholder/low-confidence field gets —
          // doesn't prevent extraction. (forge#1850: the previous `\s*$`
          // anchor silently failed to extract any TODO-flagged value, which
          // is the one case doctor most needs to see.)
          const ownerMatch = content.match(/^\s+owner:\s+"([^"]*)"/m);
          const repoMatch = content.match(/^\s+repo:\s+"([^"]*)"/m);
          if (ownerMatch) forgeOwner = ownerMatch[1].trim();
          if (repoMatch) forgeRepo = repoMatch[1].trim();

          // ── Placeholder / staleness checks (forge#1850) ────────────────
          // A config can pass the structural check above (has all three
          // required top-level keys) and still be a stubbed placeholder —
          // catch that here so it's flagged before any pipeline command
          // silently consumes it (e.g. opening PRs against a wrong/guessed
          // branches.staging). Advisory (warn, not fail): a bare `--fast`
          // install with no git remote yet is a legitimate, already-tested
          // "get started, fill in details later" path — doctor should
          // surface the gap loudly without turning normal onboarding into a
          // broken-install exit code.
          if (forgeOwner === "your-github-org" || forgeRepo === "your-repo-name") {
            warn(
              "forge.yaml identity",
              "owner/repo are still placeholder values (your-github-org / your-repo-name). Run: npx forgedock init",
            );
          }

          const todoMarkers = content.match(/# TODO\(forgedock:[a-zA-Z]+\)/g) || [];
          if (todoMarkers.length > 0) {
            const uniqueFields = [...new Set(todoMarkers)].join(", ");
            warn(
              "forge.yaml placeholders",
              `${todoMarkers.length} field(s) still flagged with # TODO(forgedock:...) — verify and fill in: ${uniqueFields}`,
            );
          }

          try {
            const ctxCheck = checkContext({ configPath: forgeYamlPath, root: process.cwd(), repo: forgeOwner && forgeRepo ? `${forgeOwner}/${forgeRepo}` : "" });
            if (ctxCheck.stale) {
              warn("review context", `REVIEW_CONTEXT_STALE: ${ctxCheck.reasons.map((r) => r.detail).join("; ")}. Run: npx forgedock init --refresh-context`);
            } else if (ctxCheck.advisory) {
              warn("review context", `REVIEW_CONTEXT_STALE: generated ${ctxCheck.generated_at}, ${ctxCheck.merged_since} PRs merged since (limit ${ctxCheck.max_merged_prs}). Run: npx forgedock init --refresh-context`);
            }
          } catch { /* advisory check: never fail doctor */ }

          for (const f of validateForgeYaml(content)) (f.level === "error" ? fail : warn)(`forge.yaml ${f.code}`, f.message);

          const defaultMatch = content.match(/^\s+default:\s+"([^"]*)"/m);
          const stagingMatch = content.match(/^\s+staging:\s+"([^"]*)"/m);
          if (
            defaultMatch &&
            stagingMatch &&
            defaultMatch[1].trim() === stagingMatch[1].trim()
          ) {
            warn(
              "forge.yaml branches",
              `branches.staging equals branches.default ('${stagingMatch[1].trim()}') — verify this is intentional (some projects have no separate staging branch) rather than an undetected 'origin/staging' fallback. See docs/CONFIG.md.`,
            );
          }
        } else {
          fail("forge.yaml", `Missing required keys: ${missing.join(", ")}. Edit forge.yaml or run: npx forgedock init`);
        }
      }
    }
  }

  // ── Check 5: SessionStart hook registered ─────────────────────────────────
  {
    function detectSessionStartHookRegistered() {
      try {
        const settings = readClaudeSettings();
        const sessionStartEntries = Array.isArray(settings?.hooks?.SessionStart)
          ? settings.hooks.SessionStart
          : [];
        const hookPresent = sessionStartEntries.some((entry) => {
          if (!entry || typeof entry !== "object") return false;
          const hooks = Array.isArray(entry.hooks) ? entry.hooks : [];
          return hooks.some(
            (h) =>
              h &&
              typeof h.command === "string" &&
              isForgeSessionStartHook(h.command),
          );
        });
        return { ok: hookPresent, error: null };
      } catch (err) {
        return { ok: false, error: err.message };
      }
    }

    let hookReg = detectSessionStartHookRegistered();
    let hookRegWasBroken = false;
    if (!hookReg.error && !hookReg.ok && fix) {
      hookRegWasBroken = true;
      await runInstallRepairOnce();
      hookReg = detectSessionStartHookRegistered();
    }

    if (hookReg.error) {
      fail("SessionStart hook", `Cannot read ${CLAUDE_DIR_LABEL}/settings.json: ${hookReg.error}. Run: npx forgedock install`);
    } else if (hookReg.ok) {
      if (fix && hookRegWasBroken) {
        fixed("SessionStart hook", `registered in ${CLAUDE_DIR_LABEL}/settings.json (repaired)`);
      } else {
        pass("SessionStart hook", `registered in ${CLAUDE_DIR_LABEL}/settings.json`);
      }
    } else {
      fail(
        "SessionStart hook",
        `Run: npx forgedock doctor --fix  (or: npx forgedock install)  (writes hook entry to ${CLAUDE_DIR_LABEL}/settings.json)`,
      );
    }
  }

  // ── Check 5b: 2026 feature-gated install capabilities ─────────────────────
  {
    const detectedVer = detectClaudeVersion();
    const breakpoints = loadBreakpoints(FORGE_HOME);
    if (detectedVer === null) {
      warn(
        "Version-gated features",
        "claude CLI not detected — cannot assess 2026 feature availability. Install or add claude to PATH.",
      );
    } else {
      const vStr = Array.isArray(detectedVer) ? detectedVer.join(".") : String(detectedVer);
      const featureChecks = [
        ["effort levels", "effort_levels", "2.1.154"],
        ["SubagentStop context injection", "stop_subagent_stop_additional_context", "2.1.163"],
        ["Tool(param:value) permission rules", "tool_param_value_permission_rules", "2.1.178"],
        ["skills/commands merge", "skills_commands_merge", "2.1.196"],
        ["Sonnet 5 default + 1M context", "sonnet_5_default_1m_context", "2.1.197"],
      ];
      const unavailable = featureChecks
        .filter(([, key]) => !hasFeature(breakpoints, key, vStr))
        .map(([label, , minVer]) => `${label} (requires v${minVer}+)`);
      if (unavailable.length === 0) {
        pass(
          "Version-gated features",
          `v${vStr} — all 2026 features available`,
        );
      } else {
        warn(
          "Version-gated features",
          `v${vStr} — unavailable: ${unavailable.join(", ")}. Update Claude Code to unlock.`,
        );
      }
    }
  }

  // ── Check 5c: SessionStart hook script path integrity ─────────────────────
  // Check 5 only verifies a ForgeDock SessionStart hook ENTRY is registered
  // in settings.json — it never checks whether the script path baked into
  // that entry's command still exists on disk. For `npx forgedock` installs,
  // FORGE_HOME (and therefore the hook's script path) can resolve inside an
  // ephemeral npm/npx/pnpm/yarn cache directory (see isEphemeralCachePath()
  // in journey.mjs). If that cache is later pruned, the registered entry
  // still looks healthy to Check 5 while the file it points at is gone —
  // Claude Code sessions get no ForgeDock context injected and no error is
  // ever surfaced. This check catches that silent-failure case. (forge#1895)
  {
    let hookPathResult = detectSessionStartHookPath();
    let hookPathWasBroken = false;
    if ((hookPathResult.state === "dangling" || hookPathResult.state === "foreign") && fix) {
      hookPathWasBroken = true;
      await runInstallRepairOnce();
      hookPathResult = detectSessionStartHookPath();
    }

    if (hookPathResult.state === "error") {
      fail("SessionStart hook script path", `Cannot verify hook script path: ${hookPathResult.error}. Run: npx forgedock install`);
    } else if (hookPathResult.state === "no-entry") {
      // No registered entry — Check 5 already reports this; nothing new here.
      pass("SessionStart hook script path", "skipped — no registered hook entry (see SessionStart hook check above)");
    } else if (hookPathResult.state === "unparseable") {
      warn(
        "SessionStart hook script path",
        `Could not parse a script path out of the registered hook command ("${hookPathResult.command}"). Run: npx forgedock install`,
      );
    } else if (hookPathResult.state === "foreign") {
      warn(
        "SessionStart hook script path",
        `${hookPathResult.path} is outside the active ForgeDock install (${FORGE_HOME}) and ~/.forge — the hook runs a different tree. Run: npx forgedock doctor --fix  (or: npx forgedock install)`,
      );
    } else if (hookPathResult.state === "ok") {
      if (fix && hookPathWasBroken) {
        fixed("SessionStart hook script path", `refreshed to a valid path (${hookPathResult.path})`);
      } else {
        pass("SessionStart hook script path", `exists on disk (${hookPathResult.path})`);
      }
    } else {
      // Still dangling — either --fix wasn't passed, or the repair attempt
      // above failed to produce a resolvable path.
      fail(
        "SessionStart hook script path",
        hookPathResult.ephemeral
          ? `${hookPathResult.path} no longer exists — it was installed from an ephemeral npm/npx/pnpm/yarn cache directory that has since been cleared. Run: npx forgedock doctor --fix  (or: npm install -g forgedock  then  npx forgedock install)`
          : `${hookPathResult.path} no longer exists. Run: npx forgedock doctor --fix  (or: npx forgedock install)`,
      );
    }
  }

  // ── Check 5d: Persisted toolset home (~/.forge) ────────────────────────────
  // persistHome() (bin/journey.mjs, forge#1943) copies bin/commands/scripts/
  // templates from wherever FORGE_HOME resolved into a stable ~/.forge/ copy
  // on every `npx forgedock` install/init/update run, so ~/.claude/commands
  // symlinks and the SessionStart hook keep working after the npm/npx cache
  // that originally served them is evicted. This check reports that copy's
  // state — it is a SIBLING of (and unrelated to) the pre-existing
  // ~/.forge/{runs,index} engine-data directories used by the run-issue
  // engine (bin/engine.mjs) and the recall knowledge index (bin/recall.mjs);
  // this check never reads or writes those.
  //
  // A git-clone dev install is explicitly exempt: persistHome() skips it on
  // purpose (a clone is already stable and user-owned — see Acceptance
  // Criteria #5 on #1943), so ~/.forge/{bin,commands,...} correctly does not
  // exist for that install mode. pass() silently rather than warn — an
  // absence that isn't a problem should not read as one.
  {
    try {
      if (isGitCloneInstall) {
        pass("Persisted toolset home (~/.forge)", "skipped — git-clone install links directly from the clone");
      } else {
        const persistedHome = join(HOME, ".forge");
        const payloadDirs = ["bin", "commands", "scripts", "templates"];
        const missingDirs = payloadDirs.filter((d) => !existsSync(join(persistedHome, d)));
        const versionPath = join(persistedHome, "version");

        if (missingDirs.length === payloadDirs.length && !existsSync(versionPath)) {
          // Pre-migration state — persistHome() simply hasn't run yet for
          // this user. Not a failure: the very next `npx forgedock` run
          // creates it.
          warn(
            "Persisted toolset home (~/.forge)",
            "not yet created — run: npx forgedock install  (or npx forgedock update)",
          );
        } else if (missingDirs.length > 0) {
          warn(
            "Persisted toolset home (~/.forge)",
            `incomplete (missing: ${missingDirs.join(", ")}). Run: npx forgedock install`,
          );
        } else {
          // Package-vs-installed-commands drift comparison is factored into
          // a single shared helper (bin/registry.mjs's
          // getInstalledCommandsDriftStatus, forge#2719) so doctor, the
          // `version` command, and the SessionStart hook all agree on one
          // source of truth instead of re-deriving this logic independently.
          const { persistedVersion, isStale, unknown } = getInstalledCommandsDriftStatus(FORGE_HOME);
          if (!unknown && isStale) {
            warn(
              "Persisted toolset home (~/.forge)",
              `v${persistedVersion} — source is v${getVersion()}. Run: npx forgedock update`,
            );
          } else {
            pass("Persisted toolset home (~/.forge)", `v${persistedVersion || "unknown"} at ${persistedHome}`);
          }
        }
      }
    } catch (err) {
      warn("Persisted toolset home (~/.forge)", `Could not verify: ${err.message}`);
    }
  }

  // ── Check 6: CLAUDE.md legacy managed block (cwd, informational) ──────────
  // The journey-based install never injects a CLAUDE.md block — session
  // context comes from the SessionStart hook (see Check 5). A block's absence
  // is therefore normal and PASSes. Its presence means a legacy block from an
  // older install is still around; that's informational, not a failure —
  // `npx forgedock uninstall` removes it.
  {
    const claudeMdPath = join(process.cwd(), "CLAUDE.md");

    function detectClaudeMdBlock() {
      if (!existsSync(claudeMdPath)) return { state: "no-file", error: null };
      try {
        const content = readFileSync(claudeMdPath, "utf-8");
        if (content.includes(CLAUDE_BLOCK_BEGIN) && content.includes(CLAUDE_BLOCK_END)) {
          return { state: "has-block", error: null };
        }
        return { state: "no-block", error: null };
      } catch (err) {
        return { state: "error", error: err.message };
      }
    }

    let claudeMdResult = detectClaudeMdBlock();
    let claudeMdFixed = false;
    if (claudeMdResult.state === "has-block" && fix) {
      if (removeManagedBlock(claudeMdPath) === "removed") {
        claudeMdFixed = true;
        claudeMdResult = detectClaudeMdBlock();
      }
    }

    if (claudeMdResult.state === "error") {
      fail("CLAUDE.md legacy block", `Cannot read CLAUDE.md: ${claudeMdResult.error}`);
    } else if (claudeMdResult.state === "no-file") {
      pass(
        "CLAUDE.md legacy block",
        "no CLAUDE.md found — session context comes from the SessionStart hook",
      );
    } else if (claudeMdResult.state === "no-block") {
      if (claudeMdFixed) {
        fixed("CLAUDE.md legacy block", `removed legacy ForgeDock block from ${claudeMdPath}`);
      } else {
        pass(
          "CLAUDE.md legacy block",
          "no legacy ForgeDock block — session context comes from the SessionStart hook",
        );
      }
    } else {
      warn(
        "CLAUDE.md legacy block",
        `legacy ForgeDock block found in ${claudeMdPath} — uninstall removes it; the SessionStart hook has replaced it.${fix ? "" : " Run: npx forgedock doctor --fix"}`,
      );
    }
  }

  // ── Check 7: Required workflow labels on GitHub repo ───────────────────────
  {
    if (!forgeOwner || !forgeRepo) {
      warn(
        "GitHub workflow labels",
        "Skipped — could not resolve owner/repo from forge.yaml",
      );
    } else if (!ghAvailable) {
      warn(
        "GitHub workflow labels",
        "Skipped — gh CLI not authenticated (see check 2 above)",
      );
    } else {
      // Read expected labels from labels.json (co-located in bin/)
      const labelsJsonPath = join(__dirname, "labels.json");
      let expectedLabels = [];
      let labelsJsonOk = false;
      try {
        const labelsRaw = readFileSync(labelsJsonPath, "utf-8");
        const allLabels = JSON.parse(labelsRaw);
        expectedLabels = allLabels
          .filter((l) => l.name.startsWith("workflow:"))
          .map((l) => l.name);
        labelsJsonOk = true;
      } catch {
        warn(
          "GitHub workflow labels",
          "Could not read bin/labels.json — skipping label check",
        );
      }

      if (labelsJsonOk && expectedLabels.length > 0) {
        let existingLabels = [];
        let ghLabelOk = false;
        try {
          const out = execFileSync(
            "gh",
            ["label", "list", "-R", `${forgeOwner}/${forgeRepo}`, "--json", "name", "--limit", "200"],
            { stdio: ["ignore", "pipe", "ignore"], encoding: "utf-8" },
          );
          const parsed = JSON.parse(out);
          existingLabels = parsed.map((l) => l.name);
          ghLabelOk = true;
        } catch {
          warn(
            "GitHub workflow labels",
            `Could not fetch labels from ${forgeOwner}/${forgeRepo}. Ensure gh is authenticated and repo is accessible.`,
          );
        }

        if (ghLabelOk) {
          let missingLabels = expectedLabels.filter(
            (l) => !existingLabels.includes(l),
          );
          let labelsFixed = false;

          if (missingLabels.length > 0 && fix) {
            console.log(
              `  ${CYAN}↻${RESET}  Bootstrapping ${missingLabels.length} missing workflow label(s) on ${forgeOwner}/${forgeRepo}...`,
            );
            try {
              await labelsSetup(`${forgeOwner}/${forgeRepo}`);
              labelsFixed = true;
              const recheckOut = execFileSync(
                "gh",
                ["label", "list", "-R", `${forgeOwner}/${forgeRepo}`, "--json", "name", "--limit", "200"],
                { stdio: ["ignore", "pipe", "ignore"], encoding: "utf-8" },
              );
              existingLabels = JSON.parse(recheckOut).map((l) => l.name);
              missingLabels = expectedLabels.filter((l) => !existingLabels.includes(l));
            } catch {
              // labelsSetup() already reports its own per-label failures to
              // stdout; leave missingLabels as computed pre-fix if the
              // recheck itself fails (e.g. transient network error).
            }
          }

          if (missingLabels.length === 0) {
            if (fix && labelsFixed) {
              fixed(
                "GitHub workflow labels",
                `all ${expectedLabels.length} workflow labels now present on ${forgeOwner}/${forgeRepo}`,
              );
            } else {
              pass(
                "GitHub workflow labels",
                `all ${expectedLabels.length} workflow labels present on ${forgeOwner}/${forgeRepo}`,
              );
            }
          } else {
            fail(
              "GitHub workflow labels",
              `Run: npx forgedock doctor --fix  (or: npx forgedock labels setup --repo ${forgeOwner}/${forgeRepo})  (see bin/labels.json for definitions; missing: ${missingLabels.join(", ")})`,
            );
          }
        }
      }
    }
  }

  // ── Startup splash plugin (informational, #5312): never a failure ─────────
  pass("Startup splash", splashState({ home: HOME }) + ` (${SPLASH_PLUGIN}; install: npx forgedock, skip: --no-splash)`);

  // ── issue-watch environment (#5529, informational): a running watcher that cannot resolve claude builds nothing ──
  try {
    const [{ listWatches, watchEnvWarnings }, { watchRoot }] = await Promise.all([import("./lean/issuewatch-parity.mjs"), import("./lean/issuewatch.mjs")]);
    const rows = listWatches(watchRoot()), lines = watchEnvWarnings(rows);
    if (!rows.length) pass("issue-watch environment", "no watches");
    else if (!lines.length) pass("issue-watch environment", `${rows.length} watch(es); claude resolves where recorded`);
    else for (const l of lines) warn("issue-watch environment", l);
  } catch { /* doctor never fails on watch state */ }

  // ── Check 8: FORGE_HOME environment variable (informational) ──────────────
  // The journey-based install never exports FORGE_HOME — it isn't required
  // for the pipeline to run. It only affects orchestrate's legacy
  // classify-lane script fallback (tracked as a follow-up), so a missing
  // value is a warning, not a failure.
  {
    const envForgeHome = process.env.FORGE_HOME;
    const fh = assessForgeHome({ value: envForgeHome, sourceDir: FORGE_HOME, sourceVersion: getVersion(), persistedHome: join(HOME, ".forge") });
    if (forgeHomeIsProblem(fh)) {
      // A stale value is never "informational": forge-resolve.sh ranks FORGE_HOME above ~/.forge (#5796).
      const userValue = process.platform === "win32" ? readUserForgeHomeWin() : null;
      if (fix && userValue && clearUserForgeHomeWin()) {
        fixed("Stale FORGE_HOME", `cleared from the Windows user environment (was "${userValue}") — open a new terminal`);
      } else {
        warn("Stale FORGE_HOME", `${describeForgeHome(fh, envForgeHome, getVersion())}. ${
          userValue ? "Fix: npx forgedock doctor --fix (clears it from the Windows user environment)"
            : "Fix: remove the FORGE_HOME export from your shell profile / environment"}`);
      }
    } else if (envForgeHome) {
      pass("FORGE_HOME env var", fh.state === "current" ? `set to "${envForgeHome}" (this install)` : `set to "${envForgeHome}" (v${fh.version}, matches)`);
    } else {
      warn(
        "FORGE_HOME env var",
        "not exported — only affects orchestrate's legacy classify-lane script fallback (tracked as a follow-up). Not required for normal use.",
      );
    }
  }

  // ── Check 9: Playwright MCP registered ────────────────────────────────────
  // Playwright MCP is a guaranteed ForgeDock dependency for browser automation
  // commands (/qa-sweep). This check is advisory (warn, not fail) because MCP
  // server presence is orthogonal to the core ForgeDock install — but missing
  // it causes /qa-sweep to silently fail mid-sweep.
  {
    // Claude Code registers servers in ~/.claude.json (user + per-project) and
    // project .mcp.json; the legacy mcp_servers.json is still honoured (#4962).
    const mcpServersPath = join(GLOBAL_CLAUDE_DIR, "mcp_servers.json");
    let playwrightFound = false;
    let fileReadable = false;
    let hasMcpServers = false;
    const readJson = (p) => {
      try {
        return JSON.parse(readFileSync(p, "utf-8"));
      } catch {
        return null;
      }
    };
    const userCfg = readJson(join(HOME, ".claude.json"));
    const sources = [
      readJson(mcpServersPath),
      userCfg,
      userCfg?.projects?.[process.cwd()],
      readJson(join(process.cwd(), ".mcp.json")),
    ];
    for (const cfg of sources) {
      if (!cfg || typeof cfg !== "object") continue;
      fileReadable = true;
      const servers = cfg.mcpServers;
      if (!servers || typeof servers !== "object") continue;
      hasMcpServers = true;
      for (const [name, entry] of Object.entries(servers)) {
        const cmdStr = [
          entry?.command ?? "",
          ...(Array.isArray(entry?.args) ? entry.args : []),
        ].join(" ").toLowerCase();
        if (name.toLowerCase().includes("playwright") || cmdStr.includes("playwright")) {
          playwrightFound = true;
        }
      }
    }

    if (!fileReadable) {
      warn(
        "Playwright MCP",
        `No MCP servers file found (${CLAUDE_DIR_LABEL}/mcp_servers.json). Register Playwright MCP to enable /qa-sweep: claude mcp add playwright npx @playwright/mcp@latest`,
      );
    } else if (!hasMcpServers) {
      warn(
        "Playwright MCP",
        `MCP servers file found (${CLAUDE_DIR_LABEL}/mcp_servers.json) but it has no 'mcpServers' key. Register Playwright MCP to enable /qa-sweep: claude mcp add playwright npx @playwright/mcp@latest`,
      );
    } else if (playwrightFound) {
      pass("Playwright MCP", "registered in Claude Code MCP servers");
    } else {
      warn(
        "Playwright MCP",
        "Not registered — /qa-sweep and browser automation commands will fail. Run: claude mcp add playwright npx @playwright/mcp@latest",
      );
    }
  }

  // ── Check 11: Claude Code installed + version compatible ───────────────────
  // The compatibility floor is the @anthropic-ai/claude-code peerDependency in
  // package.json (read dynamically so it never drifts from the declared floor).
  // Not-on-PATH is a warning, not a failure: Claude Code may run as the host
  // process without exposing the `claude` CLI on PATH, so a hard fail would be a
  // false negative. Only an installed-but-too-old version is a hard failure.
  {
    // Resolve the minimum compatible version from package.json peerDependencies.
    let minClaudeVersion = "2.0.0";
    try {
      const pkgRaw = readFileSync(join(FORGE_HOME, "package.json"), "utf-8");
      const pkg = JSON.parse(pkgRaw);
      const range = pkg?.peerDependencies?.["@anthropic-ai/claude-code"];
      if (typeof range === "string") {
        const m = range.match(/(\d+\.\d+\.\d+)/);
        if (m) minClaudeVersion = m[1];
      }
    } catch {
      // package.json unreadable — keep the hardcoded fallback floor.
    }

    let claudeRaw = "";
    let claudeInstalled = false;
    try {
      claudeRaw = execSync("claude --version", {
        stdio: ["ignore", "pipe", "ignore"],
        encoding: "utf-8",
        timeout: 5000,
      }).trim();
      claudeInstalled = true;
    } catch {
      // claude CLI not on PATH
    }

    if (!claudeInstalled) {
      warn(
        "Claude Code",
        `\`claude\` CLI not found on PATH (need >= v${minClaudeVersion}). If you run Claude Code without the CLI on PATH this is fine; otherwise install it: https://docs.anthropic.com/en/docs/claude-code`,
      );
    } else {
      const verMatch = claudeRaw.match(/(\d+)\.(\d+)\.(\d+)/);
      if (!verMatch) {
        warn(
          "Claude Code",
          `installed but version string could not be parsed ("${claudeRaw}"). Expected >= v${minClaudeVersion}.`,
        );
      } else {
        const found = [
          Number(verMatch[1]),
          Number(verMatch[2]),
          Number(verMatch[3]),
        ];
        const floor = minClaudeVersion.split(".").map(Number);
        // Lexicographic semver comparison: found >= floor ?
        let compatible = true;
        for (let i = 0; i < 3; i++) {
          if (found[i] > floor[i]) break;
          if (found[i] < floor[i]) {
            compatible = false;
            break;
          }
        }
        if (compatible) {
          pass("Claude Code", `v${found.join(".")} (compatible, >= v${minClaudeVersion})`);
        } else {
          fail(
            "Claude Code",
            `v${found.join(".")} is below the supported floor v${minClaudeVersion}. Update Claude Code: https://docs.anthropic.com/en/docs/claude-code`,
          );
        }
      }
    }
  }

  // ── Check 12: GitHub App / bot token status ─────────────────────────────────
  // Informational without a refresh stamp (#4662: with one, a stale or expiring token fails). Installing the ForgeDock GitHub
  // App registers it against the account/org but does not, by itself, mint a
  // bot token: that requires the app's private key, which only the app owner
  // holds. Pipeline gh calls always use whatever `gh auth` context is active
  // locally (personal token unless the operator manually configured a bot
  // token) — this check exists so that state is surfaced instead of silent.
  // See docs/CONFIG.md "GitHub App Install" and forge#1890.
  const botTok = botTokenStatus(); // #4662: lifetime from the refresh stamp; no stamp means no refresher is installed
  const appAuth = await doctorAppAuth(); // #5301: broker/BYO App login: identity, source, rate limit
  if (appAuth.configured) {
    if (appAuth.status === "pass") pass("GitHub App / bot token", appAuth.detail);
    else warn("GitHub App / bot token", appAuth.detail);
  } else if (botTok.configured) {
    const min = (ms) => Math.round(ms / 60000);
    const detail = botTok.remainingMs != null ? `${min(botTok.remainingMs)} min left, refreshed ${min(botTok.ageMs)} min ago (${botTok.refreshedAt})` : botTok.reason;
    if (botTok.ok) pass("GitHub App / bot token", detail);
    else fail(`GitHub App / bot token: ${botTok.reason} (${detail})`, "run scripts/refresh-bot-token.sh and install the timer: docs/CONFIG.md \"Bot token refresh\"");
  } else {
    warn(
      "GitHub App / bot token",
      "pipeline commands use your active `gh auth` (personal token, unless you've manually configured a bot token). Installing the GitHub App alone does not create one — see docs/CONFIG.md \"GitHub App Install\".",
    );
  }

  // ── Check 13: Resource hygiene (#4183) ──────────────────────────────────────
  // Owned leftovers (stale lane ledgers, forgedock-labelled docker, lean-*/agent-* worktrees, lane branches,
  // ~/.forge/tmp scratch) with counts and sizes; unowned stale ones are only reported. --fix runs the reaper with the
  // forge.yaml hygiene TTLs. Never a failure: a leftover slows the host, it does not break the install.
  {
    try {
      const gc = await import("./gc.mjs");
      const probes = gc.makeGcProbes({ cwd: process.cwd() });
      const h = gc.readHygiene(process.cwd());
      const plan = await gc.planGc({ probes, ttlMs: gc.hygieneTtls(h), deleteMergedBranches: h.delete_merged_branches });
      const applied = fix ? await gc.applyGc(plan, probes) : null;
      if (applied && applied.reclaimed.length > 0) fixesApplied++;
      // #5421: free disk on the worktree root and ~/.forge against hygiene.min_free_gb; --fix also installs the timer.
      let disk = null;
      try {
        const host = (await import("./lean/effects.mjs")).makeHostProbe();
        const mbs = [];
        for (const p of host.hygienePaths(process.cwd())) { try { mbs.push(await host.freeMb(p)); } catch { /* unreadable path */ } }
        if (mbs.length) disk = { freeGb: Math.min(...mbs) / 1024, minFreeGb: h.min_free_gb };
      } catch { disk = null; }
      let r = gc.hygieneCheck(plan, { applied, disk });
      if (fix && h.schedule) { const sr = await installHygieneSchedule(process.cwd()); if (sr?.status === "installed") fixesApplied++; if (sr?.status === "failed") r = { ...r, detail: `${r.detail}; schedule: ${sr.detail}` }; }
      if (r.status === "pass") pass("Resource hygiene", r.detail);
      else warn("Resource hygiene", r.detail);
    } catch (e) {
      warn("Resource hygiene", `could not inspect ForgeDock leftovers: ${String(e?.message ?? e).slice(0, 200)}`);
    }
  }

  // ── Check 13b: Pool agent free disk (#5535) ─────────────────────────────────
  // Per agent from the router's GET /agents; warns below hygiene.min_free_gb. Skipped without a pool router; never a failure.
  {
    try {
      const { poolRouterConfig, remoteTransportFor } = await import("./lean/execution.mjs");
      const endpoint = poolRouterConfig({ env: process.env })?.endpoint;
      if (endpoint) {
        const gc = await import("./gc.mjs");
        const t = remoteTransportFor({ provider: "pool", endpoint }, { env: process.env });
        const r = gc.poolDiskCheck(await t.agentDisk(), gc.readHygiene(process.cwd()).min_free_gb);
        if (r.status === "pass") pass("Pool disk", r.detail);
        else warn("Pool disk", r.detail);
      }
    } catch (e) {
      warn("Pool disk", `could not read pool agent disk: ${String(e?.message ?? e).slice(0, 160)}`);
    }
  }

  // ── Check 14: Router/schedd restarts (#4673) ───────────────────────────────
  // A restart in the last hour usually means an OOM killer or SIGTERM took the coordinator and dropped in-flight lanes. Warn only.
  {
    try {
      const { restartCheck } = await import("./pool/health.mjs");
      for (const unit of ["computeshare-router", "forgedock-schedd"]) {
        const r = restartCheck({ unit });
        if (r.status === "warn") warn(`Restarts: ${unit}`, r.detail);
        else if (r.status === "pass") pass(`Restarts: ${unit}`, r.detail);
      }
    } catch { /* no systemd here: nothing to report */ }
  }

  // ── Check 15: repo release instructions vs the ForgeDock release guide (#6833) ──────────────────────────────
  // CLAUDE.md / AGENTS.md / devdocs/WORKFLOW.md with their own release or promotion procedure (freeze staging, hand promotion,
  // pause batches) contradict `forgedock release`. Warning only; never edits the repo.
  try {
    const { scanInstructionFiles, conflictDetail, RELEASE_GUIDE } = await import("./lean/release-guide.mjs");
    const found = scanInstructionFiles(process.cwd());
    if (found.length) warn("Release instructions", conflictDetail(found));
    else pass("Release instructions", `no repo-local release procedure found (guide: ${RELEASE_GUIDE})`);
  } catch { /* advisory: never fail doctor */ }

  // ── Outcome loop status (#6645): informational line, absent when all four features are configured ──
  try {
    const { readOutcomeLoop, outcomeLoopLine } = await import("./lean/outcome-loop.mjs");
    const ol = outcomeLoopLine(readOutcomeLoop(process.cwd()));
    if (ol) console.log(`  ${ol}`);
  } catch { /* advisory: never fail doctor */ }

  // ── Summary ────────────────────────────────────────────────────────────────
  console.log("");
  if (fix && fixesApplied > 0) {
    console.log(`${CYAN}${BOLD}${fixesApplied} issue(s) auto-fixed.${RESET}`);
  }
  if (failures === 0 && warnings === 0) {
    console.log(`${GREEN}${BOLD}All checks passed.${RESET} ForgeDock installation is healthy.`);
  } else if (failures === 0) {
    console.log(`${YELLOW}${BOLD}${warnings} warning(s).${RESET} Checks passed with notes above.`);
  } else {
    console.log(
      `${RED}${BOLD}${failures} check(s) failed${warnings > 0 ? `, ${warnings} warning(s)` : ""}.${RESET} See fix hints above.`,
    );
    if (!fix) {
      console.log(`  Some of these may be auto-fixable: run ${CYAN}npx forgedock doctor --fix${RESET}`);
    }
  }
  console.log("");

  return failures > 0 ? 1 : 0;
}

function help(all = false) {
  // splash() already rendered the logo to stderr; the help text itself goes to stdout (it is the requested artifact).
  // Fit the terminal (100 columns when stdout is not a TTY: CI logs, pipes).
  const width = guideWidth(process.stdout);
  process.stdout.write((all ? fullHelp({ width }) : topLevelHelp({ width })) + "\n");
}

/**
 * `forgedock run <command> [args...]` — execute a ForgeDock command spec
 * headlessly, outside of an interactive Claude Code session (CI or local).
 *
 * Flags:
 *   --dry-run                    Preview the assembled prompt + tool plan; no call made.
 *   --model <id>                 Override the model (see resolution order below; api backend only).
 *   --max-iterations <n>         Bound the tool-use loop (default: 50; api backend only).
 *   --backend <cli|api|auto>     Execution backend (see below; default: auto).
 *
 * Two execution backends (issue #2003):
 *   - "cli": shells out to the local Claude Code CLI (`claude --print ...`),
 *     reusing whatever credentials it already has (Pro/Max OAuth or a
 *     CLI-managed key). No ANTHROPIC_API_KEY needed. Requires `claude` on PATH.
 *   - "api": drives the Anthropic SDK directly. Requires ANTHROPIC_API_KEY and
 *     the optional @anthropic-ai/sdk dependency. Needed for CI/headless
 *     environments without an interactively-authenticated `claude` CLI.
 *   - "auto" (default): prefers "cli" when a working `claude` install is
 *     detected, otherwise falls back to "api" unchanged — existing callers
 *     that never pass --backend see no behavior change when `claude` isn't
 *     installed.
 *
 * The runtime itself lives in bin/runner.mjs.
 *
 * Model resolution order (highest precedence first; api backend only — the
 * cli backend uses whatever model the `claude` CLI itself is configured for):
 *   1. --model <id>                        This flag.
 *   2. $FORGEDOCK_MODEL                    Env var, below.
 *   3. forge.yaml `agents.default_model`   Read from the run's cwd, if present.
 *   4. Hardcoded default                   "claude-sonnet-5" (bin/runner.mjs DEFAULT_MODEL).
 *
 * Env:
 *   FORGEDOCK_BACKEND      Default backend ("cli"|"api"|"auto") when --backend is omitted.
 *   FORGEDOCK_MODEL        Default model id when --model is omitted.
 *   FORGEDOCK_CLI_TIMEOUT_MS  Wall-clock timeout (ms) for the cli backend invocation.
 *                              Overrides forge.yaml pipeline.cli_timeout_minutes.
 *   FORGEDOCK_SHELL        Override the shell used by run_bash / the cli backend.
 *                          Defaults to bash when found (Git Bash / WSL on
 *                          Windows, /bin/bash on POSIX), falling back to the
 *                          platform default shell otherwise.
 */
async function run() {
  const runArgs = restArgs;
  let dryRun = false;
  let model;
  let maxIterations;
  let backend;
  const positional = [];
  // Consume the value for a `--flag <value>` pair at index `idx` (the flag
  // itself). Errors loudly instead of silently returning `undefined` when
  // the flag is the last token or is immediately followed by another flag —
  // both cases previously left the corresponding variable `undefined`,
  // which downstream validation treats identically to "flag omitted",
  // silently falling back to the default instead of erroring. Returns the
  // consumed value; the caller is responsible for advancing its own loop
  // index past the consumed token.
  const requireFlagValue = (flagName, idx) => {
    const value = runArgs[idx + 1];
    if (value === undefined || value.startsWith("--")) {
      process.stderr.write(
        `${RED}Missing value for ${flagName}. Usage: ${flagName} <value>${RESET}\n`,
      );
      process.exit(1);
    }
    return value;
  };
  for (let i = 0; i < runArgs.length; i++) {
    const a = runArgs[i];
    if (a === "--dry-run") {
      dryRun = true;
    } else if (a === "--model") {
      model = requireFlagValue("--model", i);
      i++;
    } else if (a.startsWith("--model=")) {
      model = a.slice("--model=".length);
    } else if (a === "--max-iterations") {
      maxIterations = parseInt(requireFlagValue("--max-iterations", i), 10);
      i++;
    } else if (a.startsWith("--max-iterations=")) {
      maxIterations = parseInt(a.slice("--max-iterations=".length), 10);
    } else if (a === "--backend") {
      backend = requireFlagValue("--backend", i);
      i++;
    } else if (a.startsWith("--backend=")) {
      backend = a.slice("--backend=".length);
    } else {
      positional.push(a);
    }
  }

  const commandName = positional[0];
  const commandArgs = positional.slice(1);

  if (!commandName) {
    process.stderr.write(
      `${RED}Usage: forgedock run <command> [args...] [--dry-run] [--model <id>] [--max-iterations <n>] [--backend <cli|api|auto>]${RESET}\n`,
    );
    process.exit(1);
  }

  // VALID_BACKENDS is imported from bin/runner.mjs (not re-hardcoded here) so
  // this CLI-layer flag check and runner.mjs's own library-layer
  // resolveBackend() validation can never structurally diverge on the set of
  // accepted values or the wording of the resulting error message (issue
  // #2013 — the two were previously independently-hardcoded Sets with
  // near-identical but not-quite-matching error text).
  const { runCommand, VALID_BACKENDS } = await import("./runner.mjs");
  if (backend !== undefined && !VALID_BACKENDS.has(backend)) {
    process.stderr.write(
      `${RED}Invalid --backend "${backend}". Must be one of: ${[...VALID_BACKENDS].join(", ")}.${RESET}\n`,
    );
    process.exit(1);
  }

  try {
    const result = await runCommand({
      commandsDir: COMMANDS_DIR,
      commandName,
      args: commandArgs,
      cwd: process.cwd(),
      dryRun,
      ...(model ? { model } : {}),
      ...(Number.isInteger(maxIterations) && maxIterations > 0
        ? { maxIterations }
        : {}),
      ...(backend ? { backend } : {}),
    });
    // Treat a non-clean stop (iteration cap hit, or a max_tokens-truncated
    // turn) as a failed run so CI/headless callers notice.
    if (
      result &&
      (result.status === "max-iterations" || result.status === "incomplete")
    ) {
      process.exitCode = 1;
    }
  } catch (err) {
    process.stderr.write(`${RED}${err.message}${RESET}\n`);
    process.exit(1);
  }
}

/**
 * `forgedock demo` — one-command demo mode (issue #1145).
 *
 * Stands up a runnable ForgeDock demo at a predictable location (default
 * ~/forgedock-demo) with zero required decisions, then prints the exact next
 * steps. Clones the live demo repo when available, otherwise falls back to the
 * bundled scaffold at FORGE_HOME/examples/forgedock-demo. The runtime lives in
 * bin/demo.mjs.
 */
async function demo() {
  const { runDemo } = await import("./demo.mjs");
  try {
    const result = await runDemo({
      forgeHome: FORGE_HOME,
      args: restArgs,
      cwd: process.cwd(),
    });
    if (result && result.status === "error") {
      process.exitCode = 1;
    }
  } catch (err) {
    process.stderr.write(`${RED}${err.message}${RESET}\n`);
    process.exit(1);
  }
}

/**
 * `forgedock watch` — live per-agent orchestration view
 *
 * Polls GitHub every 5 seconds for in-flight issues (those carrying any
 * label in the workflow-prefixed / needs-human family, derived from
 * bin/labels.json — see deriveWorkflowLabels() in bin/watch-utils.mjs,
 * forge#2235) and renders
 * a per-agent table with issue#, title, phase, elapsed time, and staleness
 * status. All data is sourced from FORGE:HEARTBEAT comments written by the
 * pipeline at each phase boundary.
 *
 * A second, independent "Findings" lane renders review-finding issues
 * regardless of workflow:* state (forge#2235) — a finding is born without
 * any workflow:* label and may never acquire one (deferred findings), so it
 * must not depend on the in-flight label set to be visible. Findings render
 * with a distinct queued/deferred/validated status, never "running".
 *
 * Stalled agents (no HEARTBEAT update within pipeline.stall_timeout_minutes)
 * are highlighted in yellow.
 *
 * If `forge.yaml` defines `repos.satellites`, each satellite repo is watched
 * in its own section in addition to the default/`--repo` repo.
 *
 * Run:  npx forgedock watch [--repo owner/repo]
 * Exit: Ctrl+C
 */
async function watch() {
  const POLL_INTERVAL_MS = 5000;
  const USE_ANSI_WATCH = process.stdout.isTTY === true && !process.env.NO_COLOR && process.env.TERM !== "dumb";
  const ISSUE_LIST_LIMIT = 500; // forge#2235 — was 30; matches phase-1-resolve.md's --limit 500 mandate
  const HEARTBEAT_BATCH_CHUNK_SIZE = 25; // keep GraphQL query size/complexity bounded

  // ── Resolve repo(s) ────────────────────────────────────────────────────────
  const explicitRepoFlag = restArgs.includes("--repo");
  const watchRepo = resolveLabelsRepo(restArgs);
  if (!watchRepo) {
    process.stderr.write(
      `${RED}No repository found.${RESET}\n` +
      `  Run from a directory with ${cyan("forge.yaml")}, or pass ${cyan("--repo owner/repo")}.\n`,
    );
    process.exitCode = 1;
    return;
  }

  // Satellite repos (forge.yaml → repos.satellites) are watched in addition
  // to the primary repo, unless the caller explicitly overrode --repo (an
  // explicit --repo means "just this one repo"). Returns [] when no
  // satellites section is present, so single-repo behavior is unchanged.
  let satelliteRepos = [];
  if (!explicitRepoFlag) {
    const forgeYamlPathForSatellites = join(process.cwd(), "forge.yaml");
    if (existsSync(forgeYamlPathForSatellites)) {
      try {
        const raw = readFileSync(forgeYamlPathForSatellites, "utf-8");
        satelliteRepos = parseSatelliteRepos(raw).filter((r) => r !== watchRepo);
      } catch { /* ignore — stay default-repo-only */ }
    }
  }
  const watchedRepos = [watchRepo, ...satelliteRepos];

  // ── Validate gh CLI auth ───────────────────────────────────────────────────
  try {
    execSync("gh auth status", { stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    process.stderr.write(
      `${RED}gh CLI is not authenticated.${RESET}\n` +
      `  Fix: run ${cyan("gh auth login")} then retry.\n`,
    );
    process.exitCode = 1;
    return;
  }

  // ── Resolve stall timeout ─────────────────────────────────────────────────
  let stallMinutes = 15;
  const forgeYamlPath = join(process.cwd(), "forge.yaml");
  if (existsSync(forgeYamlPath)) {
    try {
      const raw = readFileSync(forgeYamlPath, "utf-8");
      const m = raw.match(/^\s*stall_timeout_minutes:\s*(\d+)/m);
      if (m) stallMinutes = parseInt(m[1], 10);
    } catch { /* ignore */ }
  }

  // ── Helpers ────────────────────────────────────────────────────────────────
  function extractPhase(heartbeatBody) {
    const m = heartbeatBody.match(/\*\*Phase\*\*:\s*(.+)/);
    return m ? m[1].trim() : "unknown";
  }

  function extractTimestamp(heartbeatBody) {
    const m = heartbeatBody.match(/\*\*Timestamp\*\*:\s*(\S+)/);
    return m ? m[1].trim() : null;
  }

  function elapsedMin(isoTimestamp) {
    if (!isoTimestamp) return null;
    const ms = Date.now() - new Date(isoTimestamp).getTime();
    return Math.floor(ms / 60000);
  }

  function elapsedStr(minutes) {
    if (minutes === null) return "—";
    if (minutes < 60) return `${minutes}m`;
    return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  }

  // ── Cleanup on exit ────────────────────────────────────────────────────────
  let intervalHandle;
  function cleanup() {
    if (intervalHandle) clearTimeout(intervalHandle);
    if (USE_ANSI_WATCH) {
      process.stdout.write("\x1b[?25h"); // show cursor
    }
    process.exit(0);
  }
  process.on("SIGINT", cleanup);
  process.on("SIGTERM", cleanup);

  if (USE_ANSI_WATCH) {
    process.stdout.write("\x1b[?25l"); // hide cursor
  }

  // ── Render loop ────────────────────────────────────────────────────────────
  // Derived from bin/labels.json (forge#2235) instead of a hardcoded literal,
  // so a newly-added workflow:* label (e.g. workflow:engine-error) is watched
  // automatically without a code change. Falls back to a conservative
  // built-in list if the manifest is missing/unreadable.
  const WORKFLOW_LABELS = deriveWorkflowLabels(join(__dirname, "labels.json"));

  // Batch-fetch the latest FORGE:HEARTBEAT comment for a set of issue numbers
  // in ONE `gh api graphql` round-trip (chunked) instead of one REST call per
  // issue (forge#2235 — de-N+1). Falls back to the old per-issue REST fetch
  // for the whole set on any GraphQL error, so this optimization can never
  // make watch() go blind.
  async function fetchHeartbeatsBatch(repo, issueNumbers) {
    const result = new Map();
    if (issueNumbers.length === 0) return result;
    const [owner, name] = repo.split("/");
    if (!owner || !name) return fetchHeartbeatsPerIssueFallback(repo, issueNumbers);

    try {
      for (const chunk of chunkArray(issueNumbers, HEARTBEAT_BATCH_CHUNK_SIZE)) {
        const query = buildHeartbeatBatchQuery(owner, name, chunk);
        const raw = execFileSync(
          "gh",
          ["api", "graphql", "-f", `query=${query}`],
          { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] },
        );
        const parsed = parseHeartbeatBatchResponse(JSON.parse(raw));
        for (const [num, body] of parsed) result.set(num, body);
      }
      return result;
    } catch {
      // GraphQL batch failed (auth scope gap, malformed query, rate limit) —
      // fall back to the pre-forge#2235 per-issue REST behavior so watch()
      // degrades gracefully instead of losing heartbeat data entirely.
      return fetchHeartbeatsPerIssueFallback(repo, issueNumbers);
    }
  }

  function fetchHeartbeatsPerIssueFallback(repo, issueNumbers) {
    const result = new Map();
    for (const num of issueNumbers) {
      try {
        const commentsJson = execFileSync(
          "gh",
          ["api", `repos/${repo}/issues/${num}/comments`,
           "--jq", "[.[] | select(.body | contains(\"FORGE:HEARTBEAT\"))] | last | .body // \"\""],
          { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] },
        ).trim();
        if (commentsJson && commentsJson !== '""' && commentsJson !== "") {
          result.set(num, commentsJson.replace(/^"|"$/g, "").replace(/\\n/g, "\n"));
        } else {
          result.set(num, null);
        }
      } catch {
        result.set(num, null);
      }
    }
    return result;
  }

  // Renders a normalized priority for the "Pri" column, accepting both the
  // canonical `priority:P<n>` label form and the bare `P<n>` form used by
  // some consumer repos (forge#2232 / forge#2235).
  function priorityCell(issue) {
    return normalizePriority(issue.labels || []) || "—";
  }

  async function renderRepo(repo) {
    const rows = [["#", "Pri", "Title", "Phase", "Elapsed", "Status"]];
    const findingsRows = [["#", "Pri", "Title", "Status"]];
    let anyIssues = false;
    const inFlightNumbers = new Set();
    const issuesByLabel = [];

    // ── In-flight lane: one query per workflow:*/needs-human label ──────────
    for (const label of WORKFLOW_LABELS) {
      let issueJson;
      try {
        // Use execFileSync with argument array to avoid shell injection via repo
        issueJson = execFileSync(
          "gh",
          ["issue", "list", "-R", repo, "--state", "open",
           "--label", label, "--limit", String(ISSUE_LIST_LIMIT), "--json", "number,title,labels"],
          { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] },
        );
      } catch {
        continue;
      }

      let issues;
      try { issues = JSON.parse(issueJson); } catch { continue; }

      if (issues.length === ISSUE_LIST_LIMIT) {
        process.stderr.write(
          `${YELLOW}WARNING: label '${label}' on ${repo} returned exactly ${ISSUE_LIST_LIMIT} issues — ` +
          `results may be truncated.${RESET}\n`,
        );
      }

      issuesByLabel.push({ label, issues });
      for (const issue of issues) inFlightNumbers.add(issue.number);
    }

    // Batch-fetch heartbeats once for every in-flight issue across all labels
    const heartbeats = await fetchHeartbeatsBatch(repo, [...inFlightNumbers]);

    for (const { label, issues } of issuesByLabel) {
      for (const issue of issues) {
        anyIssues = true;
        let phase = label.replace("workflow:", "");
        let elapsed = null;

        const body = heartbeats.get(issue.number);
        if (body) {
          phase = extractPhase(body) || phase;
          const ts = extractTimestamp(body);
          elapsed = elapsedMin(ts);
        }

        const isStalled = elapsed !== null && elapsed >= stallMinutes;
        const isBlocked = label === "needs-human";
        const status = isBlocked ? "BLOCKED" : isStalled ? "STALLED" : "running";

        const titleTrunc = issue.title.length > 38 ? issue.title.slice(0, 35) + "..." : issue.title;
        const phaseShort = phase.length > 30 ? phase.slice(0, 27) + "..." : phase;

        const statusColored = USE_ANSI_WATCH
          ? (isBlocked ? `\x1b[31m${status}\x1b[0m` : isStalled ? `\x1b[33m${status}\x1b[0m` : `\x1b[32m${status}\x1b[0m`)
          : status;

        const titleColored = USE_ANSI_WATCH && (isStalled || isBlocked)
          ? `\x1b[33m${titleTrunc}\x1b[0m`
          : titleTrunc;

        rows.push([
          `#${issue.number}`,
          priorityCell(issue),
          titleColored,
          phaseShort,
          elapsedStr(elapsed),
          statusColored,
        ]);
      }
    }

    // ── Findings lane: review-finding issues, regardless of workflow:* state ─
    // A finding is born without any workflow:* label and may never acquire
    // one (deferred/PERMANENT_DEFERRED findings) — this lane makes them
    // visible from creation instead of only during the narrow in-flight
    // window (forge#2235).
    let anyFindings = false;
    try {
      const findingsJson = execFileSync(
        "gh",
        ["issue", "list", "-R", repo, "--state", "open",
         "--label", FINDINGS_LANE_LABEL, "--limit", String(ISSUE_LIST_LIMIT), "--json", "number,title,labels"],
        { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] },
      );
      const findings = JSON.parse(findingsJson);
      if (findings.length === ISSUE_LIST_LIMIT) {
        process.stderr.write(
          `${YELLOW}WARNING: label '${FINDINGS_LANE_LABEL}' on ${repo} returned exactly ${ISSUE_LIST_LIMIT} issues — ` +
          `results may be truncated.${RESET}\n`,
        );
      }
      for (const issue of findings) {
        // Findings that already carry a workflow:* label are in-flight and
        // already rendered above — do not double-render them here.
        if (hasWorkflowLabel(issue.labels || [], WORKFLOW_LABELS)) continue;

        anyFindings = true;
        const findingStatus = classifyFindingStatus(issue.labels || []); // validated | false-positive | queued | deferred
        const statusDisplay = findingStatus.toUpperCase();
        const statusColored = USE_ANSI_WATCH
          ? (findingStatus === "validated" ? `\x1b[32m${statusDisplay}\x1b[0m`
             : findingStatus === "false-positive" ? `\x1b[90m${statusDisplay}\x1b[0m`
             : `\x1b[36m${statusDisplay}\x1b[0m`) // queued / deferred
          : statusDisplay;

        const titleTrunc = issue.title.length > 38 ? issue.title.slice(0, 35) + "..." : issue.title;

        findingsRows.push([
          `#${issue.number}`,
          priorityCell(issue),
          titleTrunc,
          statusColored,
        ]);
      }
    } catch { /* findings lane best-effort — never blocks the in-flight table */ }

    return { repo, rows, anyIssues, findingsRows, anyFindings };
  }

  async function render() {
    const now = new Date().toISOString().replace("T", " ").slice(0, 19) + " UTC";
    const results = [];
    for (const repo of watchedRepos) {
      results.push(await renderRepo(repo));
    }

    if (USE_ANSI_WATCH) {
      process.stdout.write("\x1b[2J\x1b[H"); // clear screen + home
    } else {
      process.stdout.write(`\n${"─".repeat(60)}\n`);
    }

    const repoLabel = watchedRepos.length > 1 ? `${watchedRepos.length} repos` : watchRepo;
    process.stdout.write(`${BOLD}ForgeDock Watch${RESET} — ${dim(repoLabel)}  ${dim(now)}\n\n`);

    for (const { repo, rows, anyIssues, findingsRows, anyFindings } of results) {
      if (watchedRepos.length > 1) {
        process.stdout.write(`${BOLD}${repo}${RESET}\n`);
      }

      if (!anyIssues || rows.length === 1) {
        process.stdout.write(`  ${dim("No in-flight issues. All quiet.")}\n`);
      } else {
        process.stdout.write(table(rows, { header: true }));
      }

      if (anyFindings && findingsRows.length > 1) {
        process.stdout.write(`\n${BOLD}Findings${RESET} ${dim("(review-finding — queued/deferred/validated)")}\n`);
        process.stdout.write(table(findingsRows, { header: true }));
      }

      if (watchedRepos.length > 1) process.stdout.write("\n");
    }

    if (USE_ANSI_WATCH) {
      process.stdout.write(`\n${dim("Refreshing every 5s — Ctrl+C to exit")}\n`);
    }
  }

  // Self-scheduling render loop — each render awaits completion before
  // scheduling the next, preventing overlapping cycles when GitHub API
  // latency exceeds the poll interval (forge#1428). The scheduled timeout is
  // the ONLY handle keeping the event loop alive for this command — it must
  // stay ref'd, or Node exits after the first render despite printing
  // "Refreshing every Ns — Ctrl+C to exit" (forge#1593). The only intended
  // exit path is SIGINT/SIGTERM → cleanup(), which restores the cursor.
  async function scheduleRender() {
    await render();
    intervalHandle = setTimeout(scheduleRender, POLL_INTERVAL_MS);
  }
  await scheduleRender();
}

// The journey-routed commands render their own branded marks (hero/compact);
// splash() would double-brand them. Engine-surface commands, help, and
// unknown-command output keep the logo.
const SPLASH_COMMANDS = new Set(["run", "bootstrap", "run-issue", "orchestrate", "triage", "probe", "gc", "resume-stalled", "demo", "first-run", "doctor", "watch", "help", "--help", "-h"]);
const KNOWN_COMMANDS = new Set([
  "install", "init", "enable", "disable", "status", "uninstall", "update",
  "run", "bootstrap", "backend-check", "run-issue", "capture-pages", "orchestrate", "milestone", "milestone-sync", "fix-close-reasons", "guards", "triage", "probe", "close", "acceptance", "interfaces", "docs", "review-staging", "release", "intake", "gc", "env", "sandbox", "resume-stalled", "demo", "first-run", "doctor", "auth", "watch", "issue-watch", "prod-watch", "selftest", "labels", "config", "stats", "audit", "scorecard", "limits", "decisions", "audits", "sched", "schedd", "followups", "pool", "check", "conformance", "guide", "help", "--help", "-h",
  "ci-step", "ci-hook", "tests",
  "version", "--version", "-v",
]);
if (SPLASH_COMMANDS.has(command) || !KNOWN_COMMANDS.has(command)) splash(command);

let exitCode = 0;
// #5301: an App login puts a scoped installation token in this process's env (GH_TOKEN) for child gh calls; no login, no change.
if (command !== "auth" && command !== "ci-step" && command !== "ci-hook") await applyAuthEnv();
// #5381: installation tokens live 1h; long-running commands re-resolve before expiry so later gh calls and lanes inherit a fresh one.
if (AUTH_REFRESH_COMMANDS.has(command)) startAuthRefresh();
switch (command) {
  case "install": {
    const c = ctx();
    // Version-gated install path (#1252): detect Claude Code version and advise
    // on features available or missing. Fail-open — null version skips checks.
    if (c.claudeVersion) {
      // Gate: effort levels require v2.1.154+
      if (!hasFeature(c.breakpoints, "effort_levels", c.claudeVersion)) {
        process.stderr.write(
          `  ${YELLOW}note${RESET}  Claude Code v${c.claudeVersion} detected — effort-level frontmatter requires v2.1.154+. ` +
          `Some orchestration features will use fallback mode.\n`
        );
      }
      // Gate: tool permission rules require v2.1.178+
      if (!hasFeature(c.breakpoints, "tool_param_value_permission_rules", c.claudeVersion)) {
        process.stderr.write(
          `  ${YELLOW}note${RESET}  Claude Code v${c.claudeVersion} detected — Tool(param:value) permission rules require v2.1.178+. ` +
          `Hook-based enforcement (#1250) will not be installed.\n`
        );
      } else {
        // v2.1.178+ supports permission rules — suggest opt-in rules for pipeline safety.
        process.stderr.write(
          `  ${CYAN}tip${RESET}   Claude Code v${c.claudeVersion} supports permission rules. ` +
          `Consider adding to ~/.claude/settings.json:\n` +
          `         { "permissions": { "deny": ["Bash(git push origin main*)"] } }\n` +
          `         This prevents accidental direct pushes to main.\n`
        );
      }
    }
    if (existsSync(join(c.cwd, "forge.yaml")) && resolveState(c.cwd) === "managed-active") {
      // A configured directory may still have missing commands after uninstall.
      // Refresh managed files without re-running the configuration journey.
      await relinkAndHint();
    } else {
      exitCode = await runJourney(c);
      // Record persistHome()'s outcome (set on c.persistHomeResult inside
      // runJourney()) in the registry (forge#1943), mirroring update()'s npm
      // branch — a single, centrally-updated source of truth for doctor()
      // rather than each command re-deriving persisted-home state on its own
      // (forge#1589 split-brain precedent). Best-effort: a failed write here
      // must never turn a successful install into a failing one.
      if (c.persistHomeResult && !c.persistHomeResult.skipped) {
        try {
          await setPersistedHomeState({
            path: c.persistHomeResult.forgeHome,
            version: c.persistHomeResult.version,
          });
        } catch {
          // best-effort — see comment above
        }
      }
    }
    break;
  }
  case "init":
    exitCode = await initFlow(ctx());
    break;
  case "enable": {
    const c = ctx();
    const dir = positional[1] ? resolve(positional[1]) : c.cwd;
    await setOptOut(dir, false);
    if (!existsSync(join(dir, "forge.yaml")) && !existsSync(join(dir, ".forgedock"))) {
      writeFileSync(join(dir, ".forgedock"), "", "utf-8");
    }
    c.stdout.write(`\n  ForgeDock enabled in ${dir}.\n\n`);
    break;
  }
  case "disable": {
    const c = ctx();
    const dir = positional[1] ? resolve(positional[1]) : c.cwd;
    await setOptOut(dir, true);
    c.stdout.write(`\n  ForgeDock disabled in ${dir}. Re-enable: npx forgedock enable\n\n`);
    break;
  }
  case "status": {
    const c = ctx();
    // #5167: `--batch <id>` is not the status directory
    const statusArgs = positional.slice(1), bi = statusArgs.indexOf("--batch");
    if (statusArgs.includes("--owner-queue") || process.argv.includes("--owner-queue")) { // #6650: GitHub-only owner queue
      const { ownerQueue, renderQueue } = await import("./lean/owner-queue.mjs");
      const ri = process.argv.indexOf("--repo");
      const q = await ownerQueue({ io: { gh: async (a) => execFileSync("gh", a, { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }) }, repo: ri !== -1 ? process.argv[ri + 1] : "" });
      c.stdout.write((process.argv.includes("--json") ? JSON.stringify(q, null, 2) : renderQueue(q)) + "\n");
      break;
    }
    const statusDir = statusArgs.find((a, i) => !(bi !== -1 && (i === bi || i === bi + 1)));
    if (statusDir) c.cwd = resolve(statusDir);
    await statusScreen(c);
    await batchHealthSection(c, bi === -1 ? null : statusArgs[bi + 1] ?? null);
    await watchHealthSection(c);
    break;
  }
  case "uninstall":
    await uninstall();
    break;
  case "update":
    await update();
    break;
  case "opencode": {
    const action = restArgs[0] || "install";
    const {
      getOpenCodeAdapterStatus,
      installOpenCodeAdapter,
      uninstallOpenCodeAdapter,
    } = await import("./opencode-adapter.mjs");
    if (action === "install") {
      const persist = await persistHome({ forgeHome: FORGE_HOME, home: HOME });
      if (persist.forgeHome === FORGE_HOME && isEphemeralCachePath(FORGE_HOME)) {
        throw new Error(
          `Cannot install OpenCode commands from ephemeral package path ${FORGE_HOME}: ` +
            `${persist.reason || "failed to persist ForgeDock under ~/.forge"}.`,
        );
      }
      const result = await installOpenCodeAdapter({
        forgeHome: persist.forgeHome || FORGE_HOME,
        home: HOME,
        includeExtras: restArgs.includes("--extras"),
      });
      process.stdout.write(
        `Installed ${result.commandCount} OpenCode commands and ${result.skillCount} skills under ${result.configDir}.\n` +
          "Restart OpenCode, then run /forge/work-on <issue>.\n",
      );
      if (result.migration.removedInstructionsFile || result.migration.removedConfigEntries > 0) {
        process.stdout.write(
          `Removed legacy OpenCode adapter artifacts (${result.migration.removedConfigEntries} config entries).\n`,
        );
      }
      for (const warning of result.migration.warnings) process.stderr.write(`Warning: ${warning}\n`);
    } else if (action === "status") {
      const result = await getOpenCodeAdapterStatus({ home: HOME });
      if (result.legacy) {
        process.stdout.write(
          "A legacy ForgeDock OpenCode adapter is installed. Re-run: npx forgedock opencode install\n",
        );
        exitCode = 1;
      } else if (!result.installed) {
        process.stdout.write(`OpenCode adapter is not installed under ${result.configDir}.\n`);
        exitCode = 1;
      } else if (!result.healthy) {
        process.stdout.write(
          `OpenCode adapter is incomplete (${result.missing.length} missing file(s)). ` +
            "Re-run: npx forgedock opencode install\n",
        );
        exitCode = 1;
      } else {
        process.stdout.write(
          `OpenCode adapter is healthy (${result.manifest.commandCount} commands, ${result.manifest.skillCount ?? 0} skills) under ${result.configDir}.\n`,
        );
      }
    } else if (action === "uninstall") {
      const result = await uninstallOpenCodeAdapter({ home: HOME });
      process.stdout.write(`Removed ${result.removed} ForgeDock-owned OpenCode file(s).\n`);
    } else {
      process.stderr.write(
        `Unknown OpenCode action: ${action}. Use install, status, or uninstall.\n`,
      );
      exitCode = 1;
    }
    break;
  }
  case "run":
    await run();
    break;
  case "plan": {
    // #4659: bootstrap-validate's dependency rules on live GitHub state
    const { runLive } = await import("../scripts/plan-validate-live.mjs");
    exitCode = await runLive(restArgs);
    break;
  }
  case "bootstrap": {
    // #4177: headless /bootstrap; --plan runs scripts/bootstrap-create.mjs directly (no LLM), a re-run resumes.
    const { runBootstrap } = await import("./bootstrap.mjs");
    try {
      const { runCommand } = await import("./runner.mjs");
      exitCode = await runBootstrap(restArgs, { runCommand, commandsDir: COMMANDS_DIR });
    } catch (err) {
      process.stderr.write(`${RED}${err.message}${RESET}\n`);
      exitCode = 1;
    }
    break;
  }
  case "backend-check": {
    // Exit codes: 0 = ready, 1 = no usable backend, 2 = bad usage (unknown option).
    // Only --quiet is accepted; anything else is a usage error so callers can tell a
    // plugin/CLI version mismatch apart from a real backend failure.
    const unknownFlag = restArgs.find((a) => a !== "--quiet");
    if (unknownFlag !== undefined) {
      process.stderr.write(`Unknown option: ${unknownFlag}\n`);
      exitCode = 2;
      break;
    }
    const { checkExecutionBackend } = await import("./runner.mjs");
    const result = checkExecutionBackend();
    if (!restArgs.includes("--quiet")) {
      process.stdout.write(`${result.ready ? "ready" : "unavailable"}: ${result.backend} (${result.reason})\n`);
    }
    if (!result.ready) exitCode = 1;
    break;
  }
  case "run-issue": {
    const { runFromCli } = await import("./engine-cli.mjs");
    try {
      const result = await runFromCli(restArgs);
      // forge#2175: make a needs-human escalation distinguishable from a
      // successful run by exit code, mirroring the resume-stalled case's
      // existing convention below (result.failed.length > 0 -> exitCode 1).
      // forge#2261: "engine-error" (the engine/tool itself broke — a fail-fast
      // CLI_BACKEND_FAILED/NO_API_KEY/NO_SDK, or an exhausted retry loop where
      // the runner never once succeeded) previously reached this same case via
      // an uncaught throw, which already set exitCode = 1 below. Now that
      // runIssue() resolves cleanly with a terminalReason instead of throwing,
      // preserve that same non-zero exit code for this reason too.
      if (result && (result.terminalReason === "needs-human" || result.terminalReason === "engine-error" || result.terminalReason === "not-retryable" || result.terminalReason === "dependency-open" || result.terminalReason === "dependency-unreadable" || result.terminalReason === "dependency-blocked" || result.terminalReason === "lane-refused")) exitCode = 1;
      // forge#3574: a lease-held deferral did NOT run the issue; exit 75
      // (EX_TEMPFAIL) so orchestrators neither count it as done nor as a failure.
      if (result && result.terminalReason === "deferred") exitCode = 75;
    } catch (err) {
      process.stderr.write(`${RED}${err.message}${RESET}\n`);
      exitCode = 1;
    }
    break;
  }
  case "review-staging": {
    // #4358: deterministic staging->main review pre-dispatch; writes one reviewer brief per roster domain.
    const { reviewStagingFromCli } = await import("./review-staging.mjs");
    exitCode = await reviewStagingFromCli(restArgs);
    break;
  }
  case "gc": {
    // Reaper (#4180): dry-run report by default; --apply reclaims only ForgeDock-owned resources (ledger, label, lane naming, own tmp).
    const { runGc } = await import("./gc.mjs");
    exitCode = await runGc(restArgs);
    break;
  }
  case "env": {
    // Environment library: per-repo dependency snapshots keyed by lockfiles + toolchain + lane_tools (bin/env)
    const { envFromCli } = await import("./env/cli.mjs");
    exitCode = await envFromCli(restArgs);
    break;
  }
  case "capture-pages": {
    // #6995: a ready-made forge.yaml pages.capture: screenshots of the changed routes, inside a lane sandbox only
    const { capturePagesFromCli } = await import("./lean/capture-pages.mjs");
    exitCode = await capturePagesFromCli(restArgs);
    break;
  }
  case "sandbox": {
    // #5450: operator control of the lane test sandboxes (verify.sandboxes): up <name>... | down | ls
    const { sandboxFromCli } = await import("./lean/testsandbox.mjs");
    exitCode = await sandboxFromCli(restArgs);
    break;
  }
  case "orchestrate": {
    const { orchestrateFromCli } = await import("./engine-cli.mjs");
    try {
      const result = await orchestrateFromCli(restArgs);
      if (result && !result.ok) exitCode = 1;
    } catch (err) {
      process.stderr.write(`${RED}${err.message}${RESET}\n`);
      exitCode = 1;
    }
    break;
  }
  case "audits": {
    // #6077: query FORGE:LANE_AUDIT comments
    const { auditsFromCli } = await import("./engine-cli.mjs");
    try {
      await auditsFromCli(restArgs);
    } catch (err) {
      process.stderr.write(`${RED}${err.message}${RESET}\n`);
      exitCode = 1;
    }
    break;
  }
  case "decisions": {
    // #4695: anchored decisions of the local index
    const { decisionsFromCli } = await import("./engine-cli.mjs");
    try {
      await decisionsFromCli(restArgs);
    } catch (err) {
      process.stderr.write(`${RED}${err.message}${RESET}\n`);
      exitCode = 1;
    }
    break;
  }
  case "check": {
    // #4364: the builder's in-session run of the engine's validate and pre-PR checks; local only
    try {
      if (restArgs[0] === "contract") { // the contract validator, run in the planning session
        const { contractCheckFromCli } = await import("./lean/contract-check.mjs");
        exitCode = contractCheckFromCli(restArgs.slice(1)).exitCode;
        break;
      }
      if (restArgs[0] === "precheck") { // the lane's exact pre-PR command set, as the engine runs it after hand-off
        const { precheckCheckFromCli } = await import("./engine-cli.mjs");
        exitCode = (await precheckCheckFromCli(restArgs.slice(1))).exitCode;
        break;
      }
      const { checkFromCli } = await import("./engine-cli.mjs");
      exitCode = (await checkFromCli(restArgs)).exitCode;
    } catch (err) {
      process.stderr.write(`${RED}${err.message}${RESET}\n`);
      exitCode = err.exitCode ?? 1;
    }
    break;
  }
  case "conformance": {
    // in-session conformance preflight: `forgedock conformance check` = `forgedock check` (validate + the engine's conformance findings)
    const { checkFromCli } = await import("./engine-cli.mjs");
    try {
      if (restArgs[0] !== "check") throw Object.assign(new Error("usage: forgedock conformance check [--repo DIR] [--base REF] [--json]"), { exitCode: 2 });
      exitCode = (await checkFromCli(restArgs.slice(1))).exitCode;
    } catch (err) {
      process.stderr.write(`${RED}${err.message}${RESET}\n`);
      exitCode = err.exitCode ?? 1;
    }
    break;
  }
  case "release": {
    const { releaseFromCli } = await import("./lean/release.mjs");
    try {
      exitCode = await releaseFromCli(restArgs);
    } catch (err) {
      process.stderr.write(`${RED}${err.message}${RESET}\n`);
      exitCode = 1;
    }
    break;
  }
  case "intake": {
    const { intakeFromCli } = await import("./lean/intake.mjs");
    try {
      await intakeFromCli(restArgs);
    } catch (err) {
      process.stderr.write(`${RED}${err.message}${RESET}\n`);
      exitCode = 1;
    }
    break;
  }
  case "issue-watch": {
    const { issueWatchFromCli } = await import("./lean/issuewatch.mjs");
    try {
      await issueWatchFromCli(restArgs);
    } catch (err) {
      process.stderr.write(`${RED}${err.message}${RESET}\n`);
      exitCode = 1;
    }
    break;
  }
  case "selftest": {
    const { selftestFromCli } = await import("./lean/selftest-live.mjs");
    try {
      if (!(await selftestFromCli(restArgs)).ok) exitCode = 1;
    } catch (err) {
      process.stderr.write(`${RED}${err.message}${RESET}\n`);
      exitCode = 1;
    }
    break;
  }
  case "prod-watch": {
    const { prodWatchFromCli } = await import("./lean/prodwatch.mjs");
    try {
      await prodWatchFromCli(restArgs);
    } catch (err) {
      process.stderr.write(`${RED}${err.message}${RESET}\n`);
      exitCode = 1;
    }
    break;
  }
  case "limits": {
    const { limitsFromCli } = await import("./engine-cli.mjs");
    try {
      await limitsFromCli(restArgs);
    } catch (err) {
      process.stderr.write(`${RED}${err.message}${RESET}\n`);
      exitCode = 1;
    }
    break;
  }
  case "followups": {
    // #6803: `followups fold` rolls the per-batch trackers into the living ledgers
    const { followupsFromCli } = await import("./lean/ledger-fold.mjs");
    try {
      await followupsFromCli(restArgs);
    } catch (err) {
      process.stderr.write(`${RED}${err.message}${RESET}\n`);
      exitCode = 1;
    }
    break;
  }
  case "schedd": {
    // #4192: the host scheduler daemon; runs until idle or SIGTERM. Lanes are detached and survive it.
    const { scheddFromCli } = await import("./engine-cli.mjs");
    try {
      await scheddFromCli(restArgs);
    } catch (err) {
      process.stderr.write(`${RED}${err.message}${RESET}\n`);
      exitCode = 1;
    }
    break;
  }
  case "pool": {
    // #4544: the built-in remote compute pool (router, enrollment, status, upgrade, remove)
    const { poolFromCli } = await import("./engine-cli.mjs");
    try {
      await poolFromCli(restArgs);
    } catch (err) {
      process.stderr.write(`${RED}${err.message}${RESET}\n`);
      exitCode = String(err.message).startsWith("usage:") ? 2 : 1;
    }
    break;
  }
  case "sched": {
    const { schedFromCli } = await import("./engine-cli.mjs");
    try {
      await schedFromCli(restArgs);
    } catch (err) {
      process.stderr.write(`${RED}${err.message}${RESET}\n`);
      exitCode = 1;
    }
    break;
  }
  case "triage": {
    const { triageFromCli } = await import("./engine-cli.mjs");
    try {
      await triageFromCli(restArgs);
    } catch (err) {
      process.stderr.write(`${RED}${err.message}${RESET}\n`);
      exitCode = 1;
    }
    break;
  }
  case "milestone-sync": {
    // On-demand milestone branch sync (#4663): PR + auto-merge under protected branches, one debounced sync PR.
    const { milestoneSyncFromCli } = await import("./engine-cli.mjs");
    try {
      exitCode = await milestoneSyncFromCli(restArgs);
    } catch (err) {
      process.stderr.write(`${RED}${err.message}${RESET}\n`);
      exitCode = 1;
    }
    break;
  }
  case "fix-close-reasons": {
    // Migration helper (#5177): delivered issues closed `not planned` are re-closed `completed`; dry run unless --apply.
    const { fixCloseReasonsFromCli } = await import("./engine-cli.mjs");
    try {
      exitCode = await fixCloseReasonsFromCli(restArgs);
    } catch (err) {
      process.stderr.write(`${RED}${err.message}${RESET}\n`);
      exitCode = 1;
    }
    break;
  }
  case "milestone": {
    // Native unattended milestone train (#4658): `forgedock milestone train <slug...>`.
    const { trainFromCli } = await import("./engine-cli.mjs");
    try {
      if (restArgs[0] !== "train") throw new Error("usage: forgedock milestone train <slug...> [--parallel-milestones N] | --resume <id> | --insert <id> <slug> | --show <id>");
      const result = await trainFromCli(restArgs.slice(1));
      if (result && !result.ok) exitCode = 1;
    } catch (err) {
      process.stderr.write(`${RED}${err.message}${RESET}\n`);
      exitCode = 1;
    }
    break;
  }
  case "guards": {
    // Fix guards (#4692): `forgedock guards list [--path p]` | `guards backfill --since <date>`.
    const { guardsFromCli } = await import("./engine-cli.mjs");
    try { exitCode = await guardsFromCli(restArgs); } catch (err) {
      process.stderr.write(`${RED}${err.message}${RESET}\n`);
      exitCode = 1;
    }
    break;
  }
  case "integration": {
    // Milestone integration runs (#4667): `forgedock integration run` for cron or a scheduled workflow.
    const { integrationFromCli } = await import("./engine-cli.mjs");
    try {
      exitCode = await integrationFromCli(restArgs);
    } catch (err) {
      process.stderr.write(`${RED}${err.message}${RESET}\n`);
      exitCode = 1;
    }
    break;
  }
  case "ci": {
    // Actions-minutes budget and CI placement policy (#5278): `forgedock ci budget`.
    const { ciFromCli } = await import("./lean/ci-budget.mjs");
    try {
      if (restArgs[0] === "cancel-superseded") { // #5718: cancel the verification runs of a superseded head (off unless verify.cancel_superseded or --mode)
        const [{ cancelSupersededFromCli }, { ciRunSeams }, { defaultGh, isValidRepo }, { resolveRepo }, { readVerify }] = await Promise.all([import("./lean/verify.mjs"), import("./lean/effects.mjs"), import("./stats/github-source.mjs"), import("./stats/index.mjs"), import("./engine-cli.mjs")]);
        const repo = resolveRepo(null);
        exitCode = await cancelSupersededFromCli(restArgs.slice(1), { gh: defaultGh, repo: isValidRepo(repo) ? repo : null, config: readVerify() ?? {}, seams: ({ repo: r }) => ciRunSeams({ gh: defaultGh, repo: r }) });
      } else exitCode = await ciFromCli(restArgs);
    } catch (err) {
      process.stderr.write(`${RED}${err.message}${RESET}\n`);
      exitCode = 1;
    }
    break;
  }
  case "tests": {
    // Test engine (#5710): `forgedock tests select|shard|recall` (affected-test selection, shard plan, shadow recall ledger).
    const { testsFromCli } = await import("./lean/testengine.mjs");
    try {
      exitCode = await testsFromCli(restArgs);
    } catch (err) {
      process.stderr.write(`${RED}${err.message}${RESET}\n`);
      exitCode = 1;
    }
    break;
  }
  case "ci-step":
  case "ci-hook": {
    // Runner-side CI event emitter (#5689): `forgedock ci-step --name <step> -- <cmd...>`, `forgedock ci-hook job-started|job-completed`.
    const { ciStepFromCli, ciHookFromCli } = await import("./lean/ci-emit.mjs");
    exitCode = await (command === "ci-step" ? ciStepFromCli : ciHookFromCli)(restArgs);
    break;
  }
  case "interfaces": {
    // Architecture and interface contracts (#5338): `forgedock interfaces check|register|contract`.
    const { interfacesFromCli } = await import("./lean/interfaces.mjs");
    try {
      exitCode = await interfacesFromCli(restArgs);
    } catch (err) {
      process.stderr.write(`${RED}${err.message}${RESET}\n`);
      exitCode = 1;
    }
    break;
  }
  case "acceptance": {
    // Feature-level acceptance (#5336): `forgedock acceptance check|run|gate`.
    const { acceptanceFromCli } = await import("./lean/acceptance.mjs");
    try {
      exitCode = await acceptanceFromCli(restArgs);
    } catch (err) {
      process.stderr.write(`${RED}${err.message}${RESET}\n`);
      exitCode = 1;
    }
    break;
  }
  case "docs": {
    // Docs gate (#5419): `forgedock docs gate --milestone T --repo owner/repo`.
    const { docsFromCli } = await import("./lean/docsgate.mjs");
    try {
      exitCode = await docsFromCli(restArgs);
    } catch (err) {
      process.stderr.write(`${RED}${err.message}${RESET}\n`);
      exitCode = 1;
    }
    break;
  }
  case "replan": {
    // Re-plan loop (#5342): `forgedock replan apply --amendment N --repo owner/repo`.
    const { replanFromCli } = await import("./lean/replan.mjs");
    try {
      exitCode = await replanFromCli(restArgs);
    } catch (err) {
      process.stderr.write(`${RED}${err.message}${RESET}\n`);
      exitCode = 1;
    }
    break;
  }
  case "close": { // #5704: `forgedock close reconcile [--repo R] [--dry-run]`; #6975: `forgedock close track <issue> --pr <n>`
    const { closeReconcileFromCli } = await import("./engine-cli.mjs");
    try {
      await closeReconcileFromCli(restArgs);
    } catch (err) {
      process.stderr.write(`${RED}${err.message}${RESET}
`);
      exitCode = 1;
    }
    break;
  }
  case "issue": { // #6426: `forgedock issue hold|release <n>` and `issue pr-check <pr>` (release the hold of every issue the PR closes)
    const [, sub, num] = positional;
    const ri = restArgs.indexOf("--repo");
    const repoArgs = ri !== -1 && restArgs[ri + 1] ? ["-R", restArgs[ri + 1]] : [];
    const gh = (args) => execFileSync("gh", args[0] === "api" ? args : [...args, ...repoArgs], { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] });
    const ok = Number.isInteger(Number(num)) && Number(num) > 0;
    try {
      if ((sub === "hold" || sub === "release") && ok) {
        const opt = (f) => { const i = restArgs.indexOf(f); return i !== -1 ? restArgs[i + 1] : undefined; };
        let body = null;
        if (sub === "hold") { // #6682: the hold comment (owner, reason, expiry) is required; validated before any label change
          let owner = opt("--owner");
          if (!owner) { try { owner = gh(["api", "user", "--jq", ".login"]).trim(); } catch { owner = ""; } }
          body = holdComment({ owner, reason: opt("--reason"), ttlH: opt("--ttl") ?? DEFAULT_HOLD_TTL_H });
          ensureHoldLabel(gh); // #6524: a repo that never re-ran `labels setup` lacks the label
        }
        gh(["issue", "edit", num, sub === "hold" ? "--add-label" : "--remove-label", HOLD_LABEL]);
        if (body) gh(["issue", "comment", num, "--body", body]);
        console.log(`#${num}: ${sub === "hold" ? `held (${HOLD_LABEL}); ForgeDock will not claim it` : "hold released; eligible on the next poll"}`);
      } else if (sub === "pr-check" && ok) {
        const pr = JSON.parse(gh(["pr", "view", num, "--json", "body,title"]));
        for (const n of releaseHeld(closingRefs(`${pr.title}\n${pr.body}`), gh, num)) console.log(`#${n}: hold released (PR #${num} links it)`);
      } else if (sub === "stale-holds") { // R10: holds older than STALE_HOLD_DAYS with no open PR closing the issue
        const prs = JSON.parse(gh(["pr", "list", "--state", "open", "--limit", "100", "--json", "title,body"]));
        const linkedPrIssues = prs.flatMap((p) => closingRefs(`${p.title}\n${p.body}`));
        const held = JSON.parse(gh(["issue", "list", "--state", "open", "--label", HOLD_LABEL, "--limit", "100", "--json", "number,title,labels,updatedAt"]));
        const stale = staleHolds(held, { now: new Date().getTime(), linkedPrIssues });
        const nowMs = new Date().getTime(); // #6682: expired or ownerless holds (FORGE:HOLD comment), released with --release
        const bad = [];
        const repo = ri !== -1 && restArgs[ri + 1] ? restArgs[ri + 1] : null; // #6843: records older than the latest forge:hold label event are stale
        const holdSince = (n) => { const ev = holdEventsArgs(n, repo); return ev ? latestLabeledAt(gh(ev)) : null; };
        for (const i of held) {
          try { const st = holdStatus(JSON.parse(gh(["issue", "view", String(i.number), "--json", "comments"])).comments ?? [], { now: nowMs, since: holdSince(i.number) }); if (st.expired || st.ownerless) bad.push({ i, st }); } catch { /* unreadable: skip */ }
        }
        if (bad.length) {
          console.log(`\n  ${HOLD_LABEL} expired or ownerless (record one with: forgedock issue hold <n> --reason "...")`);
          for (const { i, st } of bad) console.log(`    #${i.number} ${st.expired ? `expired ${st.expires}` : "no owner/expiry recorded"}`);
          if (restArgs.includes("--release")) for (const n of releaseExpired(bad.filter((b) => b.st.expired).map((b) => b.i.number), gh, { now: nowMs, repo })) console.log(`    #${n}: released`);
        }
        if (stale.length) {
          console.log(`\n  stale ${HOLD_LABEL} (older than ${STALE_HOLD_DAYS} days, no open PR) - release with: forgedock issue release <n>`);
          for (const i of stale) console.log(`    #${i.number} ${String(i.title).slice(0, 70)}`);
        }
      } else {
        console.log(`Usage: ${CYAN}npx forgedock issue hold <n> --reason "..." [--owner u] [--ttl hours] | release <n> | stale-holds [--release] [--repo owner/repo]${RESET} | ${CYAN}issue pr-check <pr>${RESET}`);
        exitCode = 1;
      }
    } catch (err) {
      process.stderr.write(`${RED}${String(err.stderr || err.message).trim()}${RESET}\n`);
      exitCode = 1;
    }
    break;
  }
  case "probe": {
    const { probeFromCli } = await import("./engine-cli.mjs");
    try {
      await probeFromCli(restArgs);
    } catch (err) {
      process.stderr.write(`${RED}${err.message}${RESET}\n`);
      exitCode = 1;
    }
    break;
  }
  case "resume-stalled": {
    const { resumeStalledFromCli } = await import("./engine-cli.mjs");
    try {
      const result = await resumeStalledFromCli(restArgs);
      if (result && result.failed && result.failed.length > 0) exitCode = 1;
    } catch (err) {
      process.stderr.write(`${RED}${err.message}${RESET}\n`);
      exitCode = 1;
    }
    break;
  }
  case "replay": {
    const { replayFromCli } = await import("./replay-timelapse.mjs");
    try {
      exitCode = await replayFromCli(restArgs);
    } catch (err) {
      process.stderr.write(`${RED}${err.message}${RESET}\n`);
      exitCode = 1;
    }
    break;
  }
  case "demo":
    await demo();
    break;
  case "first-run": {
    // #5290: propose/file small issues on this repo and run one to a PR
    const { runFirstRun } = await import("./first-run.mjs");
    const { execFileSync } = await import("node:child_process");
    const { confirm } = await import("./tui.mjs");
    const { runFromCli } = await import("./engine-cli.mjs");
    const r = await runFirstRun({
      exec: (cmd, args) => execFileSync(cmd, args, { encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"], timeout: 30000 }).trim(),
      confirmFn: confirm,
      runIssueFn: (n) => runFromCli([String(n)]),
    });
    if (r.status === "error") exitCode = 1;
    break;
  }
  case "auth": {
    const { authFromCli } = await import("./auth/app-token.mjs");
    exitCode = await authFromCli(restArgs);
    break;
  }
  case "doctor":
    if (restArgs.includes("--lanes")) {
      // #4866: the lane preflight on demand: every check with pass/fail; exit 1 when any fails
      const lc = await import("./lean/lanecheck.mjs");
      const { readExecution } = await import("./engine-cli.mjs");
      const checks = await lc.runLaneChecks({ exec: readExecution(process.cwd()), io: await lc.hostLaneIo() });
      console.log(lc.formatLaneChecks(checks));
      exitCode = checks.every((c) => c.ok) ? 0 : 1;
      break;
    }
    exitCode = await doctor(restArgs.includes("--fix"), restArgs.includes("--verbose"));
    break;
  case "report": {
    const { runReport } = await import("./report.mjs");
    await runReport(restArgs);
    break;
  }
  case "stats": {
    const { runStats } = await import("./stats/index.mjs");
    exitCode = await runStats(restArgs);
    break;
  }
  case "audit": {
    // Read-only audit of any repo's history: self-generation ratio m, regime, origin split, AI-review footprint, escapes.
    const { runAudit } = await import("./audit/index.mjs");
    exitCode = await runAudit(restArgs);
    break;
  }
  case "scorecard": {
    const { runScorecard } = await import("./stats/scorecard.mjs");
    exitCode = await runScorecard(restArgs);
    break;
  }
  case "watch":
    await watch();
    break;
  case "labels": {
    const subcommand = positional[1];
    if (!subcommand || subcommand === "setup" || subcommand.startsWith("--")) {
      const repo = resolveLabelsRepo(restArgs);
      const domainIdx = restArgs.indexOf("--domain");
      const domain = domainIdx === -1 ? { labels: [] } : buildDomainLabels(restArgs[domainIdx + 1]);
      if (domain.error) {
        console.log(`${RED}${domain.error}${RESET}`);
        exitCode = 1;
      } else if (!repo) {
        console.log(
          `${RED}No repository specified.${RESET}\n` +
            `  Pass ${cyan("--repo owner/repo")} or run from a directory with ${cyan("forge.yaml")}.`,
        );
        exitCode = 1;
      } else {
        await labelsSetup(repo, domain.labels);
      }
    } else {
      console.log(`${RED}Unknown labels subcommand: ${subcommand}${RESET}`);
      console.log(
        `Usage: ${CYAN}npx forgedock labels [setup] [--repo owner/repo] [--domain a,b,c]${RESET}`,
      );
      exitCode = 1;
    }
    break;
  }
  case "config": {
    const subcommand = positional[1];
    if (subcommand === "migrate") {
      // Directory override mirrors `status [dir]` — defaults to cwd.
      const dir = positional[2] ? resolve(positional[2]) : process.cwd();
      const result = backfillForgeYaml(dir);
      if (!result.present) {
        console.log(
          `${RED}No forge.yaml found in ${dir}.${RESET}\n` +
            `  Run ${cyan("npx forgedock init")} to generate one.`,
        );
        exitCode = 1;
      } else if (result.added.length === 0) {
        console.log(
          `${GREEN}forge.yaml already has all ${result.alreadyPresent.length} optional sections.${RESET} Nothing to migrate.`,
        );
      } else {
        console.log(`${GREEN}Backfilled ${result.added.length} missing optional section(s) into forge.yaml:${RESET}`);
        for (const key of result.added) console.log(`  ${GREEN}+${RESET} ${key}`);
        console.log(`\n  Sections already present (unchanged): ${result.alreadyPresent.join(", ") || "none"}`);
        console.log(`\n  All added sections are commented out — edit forge.yaml to enable the ones you need.`);
      }
    } else if (["history", "diff", "rollback", "record", "import-bak"].includes(subcommand)) {
      exitCode = runConfigCommand(subcommand, restArgs.slice(1), { cwd: process.cwd() });
    } else {
      console.log(`${RED}Unknown config subcommand: ${subcommand ?? "(none)"}${RESET}`);
      console.log(
        `Usage: ${CYAN}npx forgedock config migrate [dir]${RESET}\n` +
          `  Backfills any of the 16 optional forge.yaml sections missing from an existing config (idempotent).\n` +
          `       ${CYAN}npx forgedock config history | diff <n> | rollback <n> | record [reason] | import-bak [--delete]${RESET}`,
      );
      exitCode = 1;
    }
    break;
  }
  case "version":
  case "--version":
  case "-v": {
    // Print the local version immediately — must work offline/instantly,
    // no network dependency for the primary output (getVersion() reads
    // package.json off disk only). The latest-version check below is
    // best-effort: fetchLatestVersion() has its own 5s timeout and never
    // rejects, so a slow/offline network never blocks or fails this
    // command. Mirrors the version-check message pattern already used by
    // update() (see the npm/npx branch above).
    const localVersion = getVersion();
    console.log(`forgedock ${localVersion ? `v${localVersion}` : `${YELLOW}version unknown${RESET}`}`);

    // forge#2460 — getVersion() always reads FORGE_HOME/package.json. In a
    // git-clone install (including the npx-shadowing case where FORGE_HOME
    // resolves to whatever checkout the CLI is being run from), that's this
    // checkout's own version — not necessarily what a separate global npm
    // install elsewhere would report. Surface that ambiguity explicitly
    // rather than letting this read as "the" installed version, mirroring
    // the disambiguation messaging update() already prints (forge#2220).
    // WIRE:PROVEN — manual: every existing "version command" test in
    // bin/tests/router.test.mjs spawns this actual bin/forgedock.mjs file,
    // whose FORGE_HOME resolves to this repo's own git-clone root (a real
    // .git directory), so this guard evaluates true on every run of that
    // suite (`node --test bin/tests/router.test.mjs`, confirmed passing).
    // findSeparateGlobalInstall() itself fails closed to null on any error
    // (see its JSDoc) and is exercised by the "update — global npm install
    // self-update" suite below via the same resolveGlobalNpmForgedockDir()
    // helper it shares with isGlobalNpmInstall().
    if (existsSync(join(FORGE_HOME, ".git"))) {
      const separateGlobalInstall = findSeparateGlobalInstall();
      if (separateGlobalInstall) {
        console.log(
          `  ${YELLOW}Note: this is the git clone at ${FORGE_HOME}. Your global npm install at ${separateGlobalInstall} may report a different version.${RESET}`,
        );
      }
    }

    const latestVersion = await fetchLatestVersion();
    if (latestVersion && localVersion && compareVersions(latestVersion, localVersion) > 0) {
      console.log(
        `  ${GREEN}New version available: v${latestVersion}${RESET} (you have v${localVersion}). ` +
          `Run ${CYAN}npx forgedock update${RESET} to fetch it.`,
      );
    }

    // forge#2719 — surface package-vs-installed-commands drift (previously
    // only visible via `doctor` Check 5d). Uses the same shared helper doctor
    // calls, so both surfaces agree. Silent when versions match or when
    // either version is unknown (e.g. a git-clone dev install, which never
    // persists to ~/.forge — see registry.mjs's getInstalledCommandsDriftStatus).
    const driftStatus = getInstalledCommandsDriftStatus(FORGE_HOME);
    if (!driftStatus.unknown && driftStatus.isStale) {
      console.log(
        `  ${YELLOW}Installed commands are stale (v${driftStatus.persistedVersion}) vs package v${driftStatus.sourceVersion}${RESET} — run: ${CYAN}npx forgedock update${RESET}`,
      );
    }
    break;
  }
  case "help":
  case "--help":
  case "-h":
    help(positional.includes("--all") || process.argv.includes("--all"));
    break;
  case "guide":
    process.stdout.write(guideText({ width: guideWidth(process.stdout), ansi: useAnsi(process.stdout) }) + "\n");
    break;
  default:
    console.log(`${RED}Unknown command: ${command}${RESET}`);
    help();
    exitCode = 1;
}
// Natural exit: set the code and let the event loop drain so stdout is never
// truncated (spinner timers are unref'd; SIGINT listeners are removed).
// Subcommands (run/demo) may set process.exitCode themselves — never clobber
// a failure they recorded with a success code from the router.
if (exitCode !== 0) process.exitCode = exitCode;
