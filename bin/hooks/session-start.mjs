#!/usr/bin/env node
/**
 * session-start.mjs — ForgeDock SessionStart hook.
 *
 * Installed into ~/.claude/settings.json by `forgedock install`.
 * Removed by `forgedock uninstall`.
 *
 * Called by Claude Code at the start of every session. Resolves the
 * per-directory ForgeDock state and acts accordingly:
 *
 *   managed-active   → print ForgeDock context to stdout (forge.yaml summary
 *                       + available commands). If forge.yaml is missing or
 *                       stale, offer a one-shot autopilot init suggestion.
 *   managed-optedout → completely silent (no output, no context injection).
 *   unmanaged        → print a one-time, suppressible "Enable ForgeDock here?"
 *                       nudge. Subsequent sessions for the same directory are
 *                       silent after the nudge is recorded.
 *
 * Fail-open contract: any uncaught error is swallowed and the hook exits 0
 * so that a broken hook never prevents a Claude Code session from starting.
 *
 * Environment:
 *   Claude Code sets the working directory before invoking the hook, so
 *   process.cwd() reliably returns the session's project directory.
 *   FORGE_HOME is resolved at install time and baked into the command path,
 *   so this file's __dirname is always the hooks/ directory inside the
 *   ForgeDock installation.
 */

import { fileURLToPath, pathToFileURL } from "url";
import { dirname, join, resolve } from "path";
import { existsSync, readFileSync } from "fs";

// ---------------------------------------------------------------------------
// Bootstrap — resolve paths from the hook's own location, not from cwd
// ---------------------------------------------------------------------------

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
/** Absolute path to the ForgeDock installation root (parent of bin/). */
const FORGE_HOME = resolve(__dirname, "..", "..");

// ---------------------------------------------------------------------------
// Registry helpers — populated inside the try block to honour fail-open
// ---------------------------------------------------------------------------

// Declared at module scope so they are accessible from handler functions
// (handleUnmanaged) called from within the try block. Assigned inside the
// try/catch so that any import failure (missing file, permissions error,
// syntax error) is caught and the hook still exits 0. <!-- fix: forge#383 -->
let resolveState;
let nudgeSeen;
let markNudgeSeen;
// Assigned alongside the other registry.mjs helpers below — see forge#2719.
let getInstalledCommandsDriftStatus;

// ---------------------------------------------------------------------------
// forge-utils helpers — populated inside the try block to honour fail-open
// ---------------------------------------------------------------------------

// Declared at module scope so they are accessible from context-builder
// functions called from within the try block. Assigned inside the try/catch
// so that any import failure (missing file, permissions error, syntax error)
// is caught and the hook still exits 0. <!-- fix: forge#489 -->
let parseForgeYaml;
let sanitizeContextValue;

// ---------------------------------------------------------------------------
// init-detect helpers — populated inside the try block to honour fail-open
// ---------------------------------------------------------------------------

// Declared at module scope so it is accessible from handler functions
// (handleUnmanaged) called from within the try block. Assigned inside the
// try/catch so that any import failure (missing file, permissions error,
// syntax error) is caught and the hook still exits 0. <!-- fix: forge#1927 -->
let resolveGitRoot;

// #6833: the Releases section + conflict check. Loaded in its own try below: a missing module only drops that section.
let releaseGuide = null;

// ---------------------------------------------------------------------------
// Main — wrapped in try/catch to guarantee fail-open
// ---------------------------------------------------------------------------

try {
  // Import registry helpers from the same installation.
  // Placed inside try/catch to honour the fail-open contract: if registry.mjs
  // cannot be loaded (broken install, missing file, permissions error) the
  // catch block below ensures we still exit 0 without blocking Claude Code.
  //
  // Use pathToFileURL() to convert the OS-native path to a file:// URL before
  // passing it to dynamic import(). On Windows, join() produces backslash paths
  // that import() rejects with ERR_UNSUPPORTED_ESM_URL_SCHEME.
  /** @type {import('../registry.mjs')} */
  (
    { resolveState, nudgeSeen, markNudgeSeen, getInstalledCommandsDriftStatus } = await import(
      pathToFileURL(join(FORGE_HOME, "bin", "registry.mjs")).href
    )
  );

  // Import forge-utils helpers from the same installation.
  // Placed inside try/catch to honour the fail-open contract: if forge-utils.mjs
  // cannot be loaded (broken install, missing file, permissions error) the
  // catch block below ensures we still exit 0 without blocking Claude Code.
  //
  // Use pathToFileURL() to convert the OS-native path to a file:// URL before
  // passing it to dynamic import(). On Windows, join() produces backslash paths
  // that import() rejects with ERR_UNSUPPORTED_ESM_URL_SCHEME.
  /** @type {import('../forge-utils.mjs')} */
  (
    { parseForgeYaml, sanitizeContextValue } = await import(
      pathToFileURL(join(FORGE_HOME, "bin", "forge-utils.mjs")).href
    )
  );

  // Import the git-root resolver from the same installation.
  // Placed inside try/catch to honour the fail-open contract: if init-detect.mjs
  // cannot be loaded (broken install, missing file, permissions error) the
  // catch block below ensures we still exit 0 without blocking Claude Code.
  //
  // Use pathToFileURL() to convert the OS-native path to a file:// URL before
  // passing it to dynamic import(). On Windows, join() produces backslash paths
  // that import() rejects with ERR_UNSUPPORTED_ESM_URL_SCHEME.
  /** @type {import('../init-detect.mjs')} */
  (
    { resolveGitRoot } = await import(
      pathToFileURL(join(FORGE_HOME, "bin", "init-detect.mjs")).href
    )
  );

  try {
    releaseGuide = await import(pathToFileURL(join(FORGE_HOME, "bin", "lean", "release-guide.mjs")).href);
  } catch { releaseGuide = null; }

  const cwd = process.cwd();
  const state = resolveState(cwd);

  // Surface package-vs-installed-commands drift as a single non-fatal
  // advisory line (forge#2719). Uses the same shared helper doctor's
  // Check 5d and the `version` command call, so all three surfaces agree.
  // Best-effort: any failure here must never block the session, and
  // managed-optedout directories stay completely silent per this hook's
  // existing contract for that state (see the switch below).
  if (state !== "managed-optedout") {
    try {
      const driftStatus = getInstalledCommandsDriftStatus(FORGE_HOME);
      if (!driftStatus.unknown && driftStatus.isStale) {
        console.log(
          `ForgeDock: installed commands are stale (v${driftStatus.persistedVersion}) vs package v${driftStatus.sourceVersion} — run: npx forgedock update`,
        );
      }
    } catch {
      // Fail open — never let a drift-check error affect session start.
    }
  }

  switch (state) {
    case "managed-active":
      await handleManagedActive(cwd);
      break;

    case "managed-optedout":
      // Completely silent — no output, no context injection
      break;

    case "unmanaged":
      await handleUnmanaged(cwd);
      break;

    default:
      // Unknown state — fail open (silent)
      break;
  }
} catch {
  // Fail open — never block a Claude Code session
  process.exit(0);
}

// Always exit 0 regardless of what happened above
process.exit(0);

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

/**
 * Emit ForgeDock context for a managed-active directory.
 *
 * Prints a concise forge.yaml summary plus the list of available pipeline
 * commands. If forge.yaml is absent, prints a suggestion to run init instead.
 *
 * @param {string} dir - Absolute path to the project directory.
 */
async function handleManagedActive(dir) {
  const forgeYamlPath = join(dir, "forge.yaml");

  if (!existsSync(forgeYamlPath)) {
    // Directory is managed (has .forgedock marker) but has no forge.yaml yet
    console.log(buildMissingConfigContext(dir));
    return;
  }

  let forgeYaml;
  try {
    forgeYaml = readForgeYaml(forgeYamlPath);
  } catch {
    // Unreadable or corrupt forge.yaml — suggest init
    console.log(buildMissingConfigContext(dir));
    return;
  }

  console.log(buildActiveContext(dir, forgeYaml));
}

/**
 * Show a one-time suppressible nudge for unmanaged directories.
 *
 * Uses the registry to ensure the nudge fires at most once per directory.
 * After showing, records the directory so subsequent sessions are silent.
 *
 * The nudge-tracking key is the *resolved git root*, not the raw `dir` — a
 * user who launches Claude Code from a parent directory that merely contains
 * the real git repo as its single subdirectory (e.g. `Projects/` containing
 * `Projects/my-app/.git`) would otherwise have every sibling project under
 * that same parent share one nudge-seen entry: the first project to trigger
 * the nudge silently suppresses it for all the others. `resolveGitRoot`
 * degrades gracefully (falls back to the unresolved `dir`) when the case
 * doesn't apply, so this is safe to call unconditionally. <!-- fix: forge#1927 -->
 *
 * @param {string} dir - Absolute path to the project directory.
 */
async function handleUnmanaged(dir) {
  const trackingKey = resolveGitRoot(dir).root;

  if (nudgeSeen(trackingKey)) {
    // Nudge already shown — stay silent
    return;
  }

  // Show the nudge, then record it so it won't show again. The displayed
  // message still shows the raw `dir` the user is actually in — only the
  // tracking key changes.
  console.log(buildNudgeContext(dir));

  // Best-effort — if this fails the nudge may show once more next session
  await markNudgeSeen(trackingKey).catch(() => {});
}

// ---------------------------------------------------------------------------
// Context builders
// ---------------------------------------------------------------------------

/**
 * Build the context string injected for a managed-active directory with a
 * valid forge.yaml.
 *
 * @param {string} dir       - Absolute path to the project directory.
 * @param {object} forgeYaml - Parsed forge.yaml object.
 * @returns {string}
 */
function buildActiveContext(dir, forgeYaml) {
  // Sanitize the directory path before interpolating it into the context output.
  // process.cwd() is user-controlled on Linux (directory names may contain <, >,
  // or sequences that form <!-- -->), so it must be treated like any other
  // untrusted value. <!-- fix: forge#450 -->
  const safeDir = sanitizeContextValue(dir, 500) ?? "[project directory]";
  const project = forgeYaml.project ?? {};
  const projectName = sanitizeContextValue(project.name ?? null, 200);
  const owner = sanitizeContextValue(project.owner ?? null, 200);
  const repoName = sanitizeContextValue(project.repo ?? null, 200);
  const repo = owner && repoName ? `${owner}/${repoName}` : (repoName ?? null);
  const description = sanitizeContextValue(project.description ?? null, 400);

  const rawMilestone = sanitizeContextValue(forgeYaml.milestone ?? null, 200);
  const milestoneNote = rawMilestone
    ? `\n- **Active milestone**: ${rawMilestone}`
    : "";

  const nameNote = projectName ? `\n- **Project**: ${projectName}` : "";
  const repoNote = repo ? `\n- **Repo**: ${repo}` : "";
  const descNote = description ? `\n- **Description**: ${description}` : "";

  const stagingBranch = sanitizeContextValue(
    forgeYaml.branches?.staging ?? "staging",
    200,
  );
  const featurePattern = sanitizeContextValue(
    forgeYaml.branches?.feature_pattern ?? "milestone/{slug}",
    200,
  );

  // Default agent model — resolved from forge.yaml's optional
  // `agents.default_model` field, falling back to "sonnet" (the hardcoded
  // default every command spec's "Agent model policy" line already uses).
  // Rendered unconditionally, like stagingBranch/featurePattern above, so
  // command specs always have a concrete value to reference — not a
  // conditional *Note line like milestoneNote, which is omitted when unset.
  const defaultModel = sanitizeContextValue(
    forgeYaml.agents?.default_model ?? "sonnet",
    100,
  ) ?? "sonnet";

  // Sub-agent model — resolved from forge.yaml's optional
  // `agents.subagent_model` field. Governs child agents that a top-level
  // command spawns internally (e.g. /orchestrate's per-issue /work-on
  // agents, /review-pr's domain persona reviewers), which is a distinct
  // hardcoded call-site from the top-level "Agent model policy" banner that
  // `defaultModel` above already covers. Falls back to `defaultModel` (not
  // directly to "sonnet") so a project that only sets `default_model` gets
  // consistent behavior across both the main agent and its children.
  // Rendered unconditionally, same as defaultModel above. <!-- issue #1852 -->
  const subagentModel = sanitizeContextValue(
    forgeYaml.agents?.subagent_model ?? defaultModel,
    100,
  ) ?? defaultModel;

  return `\
<!-- ForgeDock: managed-active -->
**ForgeDock** is active in this directory (${safeDir}).
${nameNote}${repoNote}${descNote}${milestoneNote}
- **Staging branch**: \`${stagingBranch}\`
- **Feature branch pattern**: \`${featurePattern}\`
- **Default agent model**: \`${defaultModel}\`
- **Sub-agent model**: \`${subagentModel}\`

### Available pipeline commands

| Command | Purpose |
|---------|---------|
| /work-on | Pick up a GitHub issue and run the full pipeline |
| /orchestrate | Parallel work on multiple issues or a milestone |
| /review-pr | Context-aware PR review |
| /quality-gate | Pre-commit quality check |
| /issue | Create a well-structured GitHub issue |
| /milestone | Create, manage, and ship milestones |
| /deploy-info | Show what will deploy next |
| /analytics | Pull production analytics and create issues |
| /autopilot | Autonomous platform improvement cycle |

Hand-building an issue yourself? File it with \`/issue --hold\` (or run \`forgedock issue hold <n> --reason "..."\`) so watchers do not claim it; \`forgedock issue release <n>\` lifts it.

Run \`/help\` to see the full command list.
To remove ForgeDock commands: \`npx forgedock uninstall\`${releasesBlock(dir, forgeYaml)}`;
}

/**
 * #6833: the "Releases" section (rules rendered from forge.yaml's own release config) plus one line when a repo instruction
 * file carries its own release procedure. Best effort: any failure drops the block, never the session context.
 */
function releasesBlock(dir, forgeYaml) {
  try {
    if (!releaseGuide) return "";
    // Config values are untrusted text (forge#450): sanitize every one that reaches the rendered block.
    const clean = (v) => sanitizeContextValue(v ?? null, 100) ?? undefined;
    const safe = {
      branches: { staging: clean(forgeYaml.branches?.staging), default: clean(forgeYaml.branches?.default) },
      release: { promotion: clean(forgeYaml.release?.promotion), auto_merge: clean(forgeYaml.release?.auto_merge), mode: clean(forgeYaml.release?.mode) },
    };
    let out = "\n\n" + releaseGuide.renderReleasesSection(safe, { guide: join(FORGE_HOME, releaseGuide.RELEASE_GUIDE) });
    const line = releaseGuide.conflictLine(releaseGuide.scanInstructionFiles(dir));
    if (line) out += "\n\n" + line;
    return out;
  } catch {
    return "";
  }
}

/**
 * Build the context string shown when a managed directory is missing or has
 * a corrupt forge.yaml.
 *
 * @param {string} dir - Absolute path to the project directory.
 * @returns {string}
 */
function buildMissingConfigContext(dir) {
  // Sanitize dir before display — see forge#450.
  const safeDir = sanitizeContextValue(dir, 500) ?? "[project directory]";
  return `\
<!-- ForgeDock: managed-active (no forge.yaml) -->
**ForgeDock** is active in this directory (${safeDir}) but no \`forge.yaml\` was found.

Run autopilot init to generate your configuration automatically:
  \`npx forgedock init\`

ForgeDock's AI will infer your project structure, GitHub repo, and pipeline settings
from the codebase — then present a single annotated review screen for you to confirm.`;
}

/**
 * Build the one-time nudge shown for unmanaged directories.
 *
 * @param {string} dir - Absolute path to the project directory.
 * @returns {string}
 */
function buildNudgeContext(dir) {
  // Sanitize dir before display — see forge#450.
  const safeDir = sanitizeContextValue(dir, 500) ?? "[project directory]";
  return `\
<!-- ForgeDock: unmanaged nudge -->
**ForgeDock** is installed but not active in this directory (${safeDir}).

To activate the autonomous development pipeline here:
  \`npx forgedock init\`   — generate forge.yaml and activate ForgeDock for this project

This message will not appear again in this directory.
To remove ForgeDock commands globally, run: \`npx forgedock uninstall\``;
}

// ---------------------------------------------------------------------------
// forge.yaml reader
// ---------------------------------------------------------------------------

/**
 * Read and parse forge.yaml from the given path.
 *
 * Uses a minimal YAML parser (key: "value" lines only — sufficient for the
 * fields we need from forge.yaml). Does NOT pull in a full YAML library so
 * the hook stays fast and dependency-free.
 *
 * The real forge.yaml schema has nested sections; this returns a two-level
 * object covering the top-level keys that session-start needs.
 *
 * @param {string} path - Absolute path to forge.yaml.
 * @returns {object} Parsed forge.yaml as a plain object.
 * @throws {Error} If the file cannot be read.
 */
function readForgeYaml(path) {
  const raw = readFileSync(path, "utf-8");
  return parseForgeYaml(raw);
}

// parseForgeYaml and sanitizeContextValue are dynamically imported from
// ../forge-utils.mjs inside the try block to honour the fail-open contract.
