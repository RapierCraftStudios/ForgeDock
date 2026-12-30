/**
 * bin/runner.mjs — Standalone command runner for ForgeDock.
 *
 * Decouples ForgeDock from the Claude Code agent loop. Instead of relying on
 * Claude Code to read a `commands/*.md` spec as a slash command, this runner
 * loads the same spec, assembles a system prompt, and drives an Anthropic
 * tool-use loop directly via the Claude SDK — enabling CI/CD runs, headless
 * batch processing, and non-Claude-Code users.
 *
 * This is the foundational increment of the standalone runtime (issue #1151):
 * a generic spec-driven `run` path. Broader per-command parity, subagent
 * spawning, and streaming UI are tracked as follow-ups.
 *
 * Exports:
 *   resolveSpecPath(commandsDir, name)      → string|null   (spec file path)
 *   listCommands(commandsDir)               → string[]      (available command names)
 *   loadCommandSpec(commandsDir, name)      → {path,name,content}
 *   buildSystemPrompt(spec, opts)           → string
 *   buildCliSystemPrompt(spec)              → string        (cli-backend system prompt)
 *   buildUserMessage(name, args)            → string
 *   TOOL_DEFINITIONS                        → object[]      (Anthropic tool schemas)
 *   truncateToolResult(content)             → string        (cap + truncation marker)
 *   resolveBashShell()                      → string|undefined (explicit shell for run_bash)
 *   getToolHandlers(cwd)                    → Record<string, fn>
 *   renderDryRun(ctx)                       → string
 *   renderSummaryCard(ctx)                  → string
 *   resolveConfiguredDefaultModel(cwd)      → string|null   (forge.yaml agents.default_model, resolved)
 *   resolveConfiguredCliTimeout(cwd)        → number|null   (forge.yaml pipeline.cli_timeout_minutes, ms)
 *   runCommand(opts)                        → Promise<{status, ...}>
 *
 * Design notes:
 *   - The Anthropic SDK is a LAZY/optional dependency: it is imported only when
 *     a live run is requested (`--dry-run` and all pure helpers need no SDK and
 *     no network), keeping `npm install`/`npm test` dependency-free.
 *   - The API key is read from ANTHROPIC_API_KEY only — never written to disk
 *     or logged.
 *   - Path resolution is Windows-safe: command names use `/` separators and are
 *     joined with `path` segments. Path traversal (`..`) is rejected.
 */

import {
  readFileSync,
  existsSync,
  writeFileSync,
  readdirSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  realpathSync,
  lstatSync,
  chmodSync,
} from "fs";
import { createHash } from "crypto";
import { join, dirname, basename, resolve, relative, isAbsolute, extname, win32 as win32Path } from "path";
import os from "os";
import { execSync, spawnSync, spawn } from "child_process";
import { createRequire } from "module";
import { fileURLToPath } from "url";
import { parseForgeYaml, resolveModelAlias } from "./forge-utils.mjs";
import { DEFAULT_SPAWN_MAX_BUFFER_BYTES } from "./cli-spawn-shared.mjs";

// Package root (the directory that holds bin/, commands/ and scripts/). Exported to every
// phase child as FORGEDOCK_HOME so spec fences can source scripts/lib/*.sh without a
// cache scan. A value the operator already set is never overridden.
/** Windows drive-letter path (C:\x or C:/x) -> /c/x, the form the bash helpers accept; other paths are returned unchanged. */
export function toPosixRoot(p, platform = process.platform) {
  if (platform !== "win32") return p;
  const m = /^([A-Za-z]):[\\/](.*)$/.exec(p);
  return m ? `/${m[1].toLowerCase()}/${m[2].replace(/\\/g, "/")}` : p.replace(/\\/g, "/");
}

const FORGEDOCK_PACKAGE_ROOT = toPosixRoot(dirname(dirname(fileURLToPath(import.meta.url))));

/** Returns `env` with FORGEDOCK_HOME defaulted to the package root (never overriding a set value). */
export function withForgedockHome(env) {
  if (!env.FORGEDOCK_HOME) env.FORGEDOCK_HOME = FORGEDOCK_PACKAGE_ROOT;
  return env;
}

/** Expand a leading `~` and require an absolute result; anything else -> null. */
function absoluteTmpRoot(value) {
  const v = typeof value === "string" ? value.trim() : "";
  if (!v) return null;
  const expanded = v === "~" || v.startsWith("~/") ? join(os.homedir(), v.slice(1)) : v;
  return isAbsolute(expanded) ? expanded : null;
}

/**
 * Root of the per-run scratch dirs (forge#3572). Precedence: forge.yaml `engine.tmp_root`
 * (absolute or `~`-prefixed), else null when the operator exported their own
 * CLAUDE_CODE_TMPDIR/TMPDIR (their choice is respected and never cleaned), else `~/.forge/tmp`.
 * A null return means "operator-managed: leave the child env untouched".
 *
 * @param {string} cwd
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string|null}
 */
export function resolveRunTmpRoot(cwd, env = process.env) {
  try {
    const forgeYamlPath = join(cwd, "forge.yaml");
    if (existsSync(forgeYamlPath)) {
      const configured = absoluteTmpRoot(parseForgeYaml(readFileSync(forgeYamlPath, "utf-8"))?.engine?.tmp_root);
      if (configured) return configured;
    }
  } catch { /* unreadable config: fall through to the defaults */ }
  if (env.CLAUDE_CODE_TMPDIR || env.TMPDIR) return null;
  return join(os.homedir(), ".forge", "tmp");
}

/**
 * Stable, path-safe identity of the repo checkout: `<sanitized basename>-<8 hex of sha1(realpath)>`.
 * Local only (no network), identical across a `--retry` from the same checkout, distinct per checkout.
 * Never empty, never `.`/`..`, never contains a path separator.
 */
export function repoKey(cwd = process.cwd()) {
  let real;
  try { real = realpathSync(cwd); } catch { real = resolve(String(cwd)); }
  const name = basename(real).replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "") || "repo";
  return `${name}-${createHash("sha1").update(real).digest("hex").slice(0, 8)}`;
}

/** `<root>/<repoKey>/<issue>` for a numeric issue; null for an empty root or non-numeric issue (no path-escape, never the root). */
export function runTmpDir(root, issue, cwd = process.cwd()) {
  const id = String(issue ?? "").trim();
  return root && /^[0-9]+$/.test(id) ? join(root, repoKey(cwd), id) : null;
}

/** True when `p` is a real directory (not a symlink) owned by the current uid (uid check skipped where unavailable). */
function isOwnedRealDir(p) {
  const st = lstatSync(p);
  if (!st.isDirectory() || st.isSymbolicLink()) return false;
  return typeof process.getuid !== "function" || st.uid === process.getuid();
}

/**
 * Point TMPDIR and CLAUDE_CODE_TMPDIR at a per-run, disk-backed dir so venvs and Claude session data
 * stay off a size-limited /tmp. The dir is repo-scoped and created 0700; an existing dir that is a symlink
 * or owned by another uid is not used. No-op when the issue is unknown or the operator owns the tmp root.
 * Best-effort: any failure leaves the env unchanged.
 */
export function withRunTmpdir(env, { issue, cwd = process.cwd() } = {}) {
  const dir = runTmpDir(resolveRunTmpRoot(cwd, env), issue, cwd);
  if (!dir) return env;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const parent = dirname(dir);
    for (const d of [parent, dir]) {
      if (!isOwnedRealDir(d)) return env;
      chmodSync(d, 0o700);
    }
    env.TMPDIR = dir;
    env.CLAUDE_CODE_TMPDIR = dir;
  } catch { /* scratch stays on the inherited tmp */ }
  return env;
}

const LEASE_HOLDER_ENV_RE = /^cli_[A-Za-z0-9._-]+_[0-9]+$/;

/**
 * Stamp the phase child's env with `FORGE_LEASE_HOLDER=<engine lease id>` so the engine can tell, after a
 * SIGKILL of the engine, whether an orphaned phase child is still running (env is inherited by grandchildren).
 * An absent or malformed holder leaves the env untouched and never throws.
 */
export function withLeaseHolder(env, holder) {
  if (typeof holder === "string" && LEASE_HOLDER_ENV_RE.test(holder)) env.FORGE_LEASE_HOLDER = holder;
  return env;
}

/** First positional arg when it is an issue number (the phase arg convention), else null. */
function issueFromArgs(args) {
  const first = Array.isArray(args) ? args[0] : String(args ?? "").trim().split(/\s+/)[0];
  return /^[0-9]+$/.test(String(first ?? "")) ? String(first) : null;
}

const DEFAULT_MODEL = "claude-sonnet-5";
const DEFAULT_MAX_ITERATIONS = 50;
const DEFAULT_MAX_TOKENS = 16384;
// Default wall-clock limit for a single run_bash command. Chosen to be
// generous enough for CI steps (git clones, test suites) while bounding
// the worst-case hang to 5 minutes. Override via FORGEDOCK_BASH_TIMEOUT (ms).
const DEFAULT_BASH_TIMEOUT_MS = 5 * 60 * 1000;
// Default wall-clock limit for a single `claude --print` CLI-backend
// invocation (issue #2003). This bounds an entire command run (the CLI's own
// internal tool-use loop), not one bash step, so it is deliberately larger
// than DEFAULT_BASH_TIMEOUT_MS. This is a safety ceiling, not a cap on normal
// build work. Override via FORGEDOCK_CLI_TIMEOUT_MS (ms) or forge.yaml's
// pipeline.cli_timeout_minutes.
const DEFAULT_CLI_TIMEOUT_MS = 60 * 60 * 1000;
// Short bound for the `claude --version` presence probe used by backend
// auto-detection — this must never make --dry-run (or a live run) hang, so
// it is far shorter than DEFAULT_CLI_TIMEOUT_MS. Mirrors the timeout already
// used by the `claude --version` doctor check in bin/forgedock.mjs.
const CLI_PROBE_TIMEOUT_MS = 5000;
export const CLI_PROBE_OUTPUT_SENTINEL = "__FORGEDOCK_CLI_PATHS_END__";
/**
 * Wraps a Set in a Proxy that blocks add()/delete()/clear(), so the
 * returned collection is genuinely read-only — not just Object.frozen.
 *
 * Note: `Object.freeze(new Set(...))` does NOT prevent mutation. Set's
 * mutator methods (add/delete/clear) operate on an internal [[SetData]]
 * slot, not on the object's own enumerable properties, so Object.freeze()
 * — which only locks down property descriptors — has no effect on them;
 * `.add()` on a frozen Set still silently succeeds. A Proxy trapping the
 * mutator method names is the only reliable way to make a Set read-only.
 *
 * Two known, intentionally-accepted deviations from a plain Set (neither
 * is exercised by any current caller — grep confirms only `.has()` and
 * spread/iteration are used):
 *   - `structuredClone()` throws on a Proxy (no native [[SetData]] slot to
 *     brand-check), where it would succeed on a plain Set.
 *   - Without the `constructor` passthrough below, `.constructor` would
 *     resolve to a bound wrapper rather than `Set` itself. Special-cased
 *     here so `VALID_BACKENDS.constructor === Set` still holds.
 */
function readOnlySet(values) {
  const target = new Set(values);
  return new Proxy(target, {
    get(t, prop, receiver) {
      if (prop === "add" || prop === "delete" || prop === "clear") {
        return () => {
          throw new TypeError(
            "VALID_BACKENDS is read-only and must not be mutated.",
          );
        };
      }
      // Return the real Set constructor, not a bound wrapper — keeps
      // `VALID_BACKENDS.constructor === Set` true, matching a plain Set.
      if (prop === "constructor") return Set;
      const value = Reflect.get(t, prop, t);
      return typeof value === "function" ? value.bind(t) : value;
    },
  });
}

/**
 * Valid values for the `backend` option / --backend flag / FORGEDOCK_BACKEND
 * env. Exported (issue #2013) so bin/forgedock.mjs's CLI-layer `--backend`
 * flag validation can reuse this exact Set instead of maintaining its own
 * independently-hardcoded copy — keeps both layers' "Must be one of: ..."
 * error messages structurally unable to drift apart.
 *
 * Read-only (issue #2075): every importer (bin/engine.mjs, bin/forgedock.mjs)
 * holds a reference to this exact instance, not a copy. Without the
 * read-only wrapper above, any consumer calling .add()/.delete()/.clear()
 * on it would silently change the accepted backend values — and the "Must
 * be one of: ..." error-message wording — for every other consumer
 * simultaneously. Treat it as immutable; mutation attempts throw.
 */
export const VALID_BACKENDS = readOnlySet(["cli", "api", "auto"]);

export const FORGE_OPENCODE_CAPABILITY_ERROR = "FORGE_OPENCODE_CAPABILITY_ERROR";

/**
 * Whether the caller is an OpenCode session. The adapter sets this marker on
 * every shell environment; keeping the predicate small makes all Claude
 * backend entrypoints agree on the same runtime boundary.
 */
export function isOpenCodeRuntime(env = process.env) {
  return String(env?.FORGE_RUNTIME || "").toLowerCase() === "opencode";
}

/**
 * Refuse Claude-backed execution from an OpenCode workflow. OpenCode has its
 * own Skill/Task execution path; falling through to this runner would create a
 * competing controller and may consume Claude credentials or quota.
 */
export function assertOpenCodeNativeRuntime({
  env = process.env,
  operation = "Claude-backed ForgeDock execution",
} = {}) {
  if (!isOpenCodeRuntime(env)) return;
  const error = new Error(
    `${FORGE_OPENCODE_CAPABILITY_ERROR}: ${operation} is unavailable when FORGE_RUNTIME=opencode. Use native ForgeDock Skill/Task dispatch instead.`,
  );
  error.code = FORGE_OPENCODE_CAPABILITY_ERROR;
  throw error;
}

// Per-process memoization for isClaudeCliAvailable(), keyed by `cwd` (issue
// #2011). `runCommand()` calls resolveBackend() — and therefore, for the
// default "auto" backend, isClaudeCliAvailable() — unconditionally on every
// invocation, including every `--dry-run`. Without caching, a process that
// calls runCommand() repeatedly (e.g. bin/batch-runner.mjs driving many
// commands, or an orchestration loop) re-spawns `claude --version` on every
// single call.
//
// Bounded on two axes (issues #2057, #2058 — review findings on PR #2056):
//   1. TTL (`CLI_AVAILABILITY_CACHE_TTL_MS`): an entry older than the TTL is
//      treated as absent and re-probed, so a `claude` install/uninstall that
//      happens mid-run of a long-lived process (e.g. an orchestration loop)
//      is picked up within one TTL window instead of staying stale for the
//      rest of the process's lifetime.
//   2. Max size (`CLI_AVAILABILITY_CACHE_MAX_SIZE`): entries beyond the cap
//      evict the oldest (insertion-order, via `Map`'s iteration order and a
//      delete+re-set on refresh) so a process that probes an unbounded
//      number of distinct `cwd` values cannot grow this cache without limit.
// Each entry stores `{ available, cliPath, cachedAt }` instead of a bare
// boolean so `isClaudeCliAvailable()` can evaluate the TTL, and so the
// *same* resolved absolute executable path the probe validated can be
// reused by `runCliBackend()`'s production invocation (issue #2741) — see
// `resolveClaudeCliBinary()` below. `cliPath` is `null` when unavailable or
// when the probe succeeded but no path-like line could be parsed out of it
// (e.g. an injected test `execImpl` that returns a bare version string).
const CLI_AVAILABILITY_CACHE_TTL_MS = 60_000;
const CLI_AVAILABILITY_CACHE_MAX_SIZE = 100;
const cliAvailabilityCache = new Map();
// #5844: cwds whose last probe timed out (host load). A timeout says nothing about absence, so it is never written to
// the cache above; this marker lets callers tell "busy" from "absent". Cleared by the next probe that gets an answer.
const cliProbeTimeouts = new Set();
const CLI_PROBE_RETRY_FACTOR = 3;
const isProbeTimeout = (err) => err?.code === "ETIMEDOUT" || err?.killed === true || err?.signal === "SIGTERM";
/** True when the last probe for `cwd` timed out instead of answering (#5844). */
export const cliProbeTimedOut = (cwd = process.cwd()) => cliProbeTimeouts.has(cwd);
// Windows path types emitted by npm's shim generator. Native executables are
// directly spawnable; .cmd/.bat files must be resolved to their trusted native
// target before spawning because Node cannot exec them with shell:false.
const WINDOWS_SPAWNABLE_EXTENSIONS = new Set([".exe", ".cmd", ".bat", ".com"]);
// Cap tool-result payloads so a large file read or verbose command does not
// blow the context window in a single turn.
const MAX_TOOL_RESULT_CHARS = 100_000;
// Sentinel appended to a tool result that was sliced to MAX_TOOL_RESULT_CHARS,
// so the model can tell its input was cut rather than treating it as complete.
const TRUNCATION_MARKER = "\n…[truncated]";

/**
 * Cap a tool-result string to MAX_TOOL_RESULT_CHARS, appending a visible
 * truncation marker when (and only when) the content was actually sliced.
 * Short results are returned unchanged.
 *
 * @param {string} content
 * @returns {string}
 */
export function truncateToolResult(content) {
  const str = String(content ?? "");
  if (str.length <= MAX_TOOL_RESULT_CHARS) return str;
  return str.slice(0, MAX_TOOL_RESULT_CHARS) + TRUNCATION_MARKER;
}

/**
 * Resolve the project-configured default model from forge.yaml's
 * `agents.default_model` field, if present.
 *
 * Reads `{cwd}/forge.yaml` (a fixed, non-agent-controlled filename — not the
 * LLM-facing `resolveConfinedPath` path-confinement helper used for tool-call
 * paths below), parses it with the shared `parseForgeYaml`, and resolves the
 * `agents.default_model` alias (`sonnet`/`opus`/`haiku`, or a pass-through
 * full model ID) via `resolveModelAlias`.
 *
 * Fail-soft: returns `null` on any failure (forge.yaml missing, unreadable,
 * malformed, or the field absent) so the headless runner keeps working with
 * zero configuration — this is a fallback tier, not a requirement.
 *
 * @param {string} cwd - Working directory to look for forge.yaml in.
 * @returns {string|null}
 */
export function resolveConfiguredDefaultModel(cwd) {
  try {
    const forgeYamlPath = join(cwd, "forge.yaml");
    if (!existsSync(forgeYamlPath)) return null;
    const raw = readFileSync(forgeYamlPath, "utf-8");
    const parsed = parseForgeYaml(raw);
    const configured = parsed?.agents?.default_model;
    return resolveModelAlias(configured);
  } catch {
    return null;
  }
}

/**
 * Whether the owner approved the paid API backend as the `auto` fallback (#4257).
 * Needs both forge.yaml `execution.agent_backend: api` in `cwd` (repo owner) and
 * env `FORGEDOCK_ALLOW_API_BACKEND=1` (host owner), so a committed config edit
 * alone cannot start billing an API key. Never throws.
 *
 * @param {{cwd?: string, env?: object}} [opts]
 * @returns {boolean}
 */
export function isApiBackendApproved({ cwd = process.cwd(), env = process.env } = {}) {
  if (String(env?.FORGEDOCK_ALLOW_API_BACKEND ?? "").trim() !== "1") return false;
  try {
    const forgeYamlPath = join(cwd, "forge.yaml");
    if (!existsSync(forgeYamlPath)) return false;
    return parseForgeYaml(readFileSync(forgeYamlPath, "utf-8"))?.execution?.agent_backend === "api";
  } catch {
    return false;
  }
}

/** #4257: typed error when `auto` finds no usable CLI and the API backend is not approved. */
function cliUnavailableError(detail = "The claude CLI is not available") {
  const err = new Error(
    `${detail}, and the API backend is never used implicitly. Install and authenticate the \`claude\` CLI, ` +
      "or opt in to the API backend (forge.yaml `execution.agent_backend: api` plus FORGEDOCK_ALLOW_API_BACKEND=1), " +
      "or pass --backend api.",
  );
  err.code = "CLI_BACKEND_UNAVAILABLE";
  return err;
}

/**
 * Resolve the CLI backend timeout from forge.yaml's
 * `pipeline.cli_timeout_minutes` field, if it is a positive integer.
 *
 * @param {string} cwd - Working directory to look for forge.yaml in.
 * @returns {number|null} Timeout in milliseconds, or null when not configured.
 */
export function resolveConfiguredCliTimeout(cwd) {
  try {
    const forgeYamlPath = join(cwd, "forge.yaml");
    if (!existsSync(forgeYamlPath)) return null;
    const raw = readFileSync(forgeYamlPath, "utf-8");
    const minutes = Number(parseForgeYaml(raw)?.pipeline?.cli_timeout_minutes);
    return Number.isFinite(minutes) && Number.isInteger(minutes) && minutes > 0
      ? minutes * 60 * 1000
      : null;
  } catch {
    return null;
  }
}

/**
 * Derive the flat forge.yaml key stem for a runner command name (forge#3589).
 * `parseForgeYaml` only supports `section:` + one nested `key: scalar` level,
 * so per-command settings live flat under `engine:` as `<stem>_model` /
 * `<stem>_max_turns`, where the stem is the command name with every
 * non-alphanumeric character replaced by `_`
 * (`review-pr-staging` -> `review_pr_staging`, `work-on/review` -> `work_on_review`).
 * The single derivation shared by the resolver, docs, and tests.
 *
 * @param {string} commandName
 * @returns {string}
 */
export function engineConfigKey(commandName) {
  return String(commandName ?? "").replace(/[^A-Za-z0-9]/g, "_");
}

// A model value reaches argv as a discrete element (no shell), but is still
// restricted to the characters real model ids/aliases use.
const CLI_MODEL_PATTERN = /^[A-Za-z0-9._:[\]-]+$/;

/**
 * Validate a model string destined for `--model`. Returns the trimmed value,
 * or `null` when absent/invalid (never forwarded).
 *
 * @param {unknown} value
 * @returns {string|null}
 */
export function sanitizeCliModel(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= 128 && CLI_MODEL_PATTERN.test(trimmed)
    ? trimmed
    : null;
}

/**
 * Validate a turn bound destined for `--max-turns`: a positive integer (number
 * or all-digit string), else `null`.
 *
 * @param {unknown} value
 * @returns {number|null}
 */
export function sanitizeMaxTurns(value) {
  if (typeof value === "string" && !/^\d{1,6}$/.test(value.trim())) return null;
  const n = typeof value === "string" ? Number(value.trim()) : value;
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/**
 * Resolve per-command CLI settings from forge.yaml's flat
 * `engine.<stem>_model` / `engine.<stem>_max_turns` keys (forge#3589), where
 * `<stem>` comes from `engineConfigKey(commandName)`. Opt-in: with no config
 * both fields are `null`. Fail-soft on any read/parse error. Invalid values
 * are dropped (never forwarded to argv).
 *
 * @param {string} cwd
 * @param {string} commandName
 * @returns {{model: string|null, maxTurns: number|null}}
 */
export function resolveCommandEngineSettings(cwd, commandName) {
  const none = { model: null, maxTurns: null };
  try {
    const forgeYamlPath = join(cwd, "forge.yaml");
    if (!existsSync(forgeYamlPath)) return none;
    const engine = parseForgeYaml(readFileSync(forgeYamlPath, "utf-8"))?.engine;
    if (!engine || typeof engine !== "object") return none;
    const stem = engineConfigKey(commandName);
    if (!stem) return none;
    return {
      model: sanitizeCliModel(resolveModelAlias(engine[`${stem}_model`])),
      maxTurns: sanitizeMaxTurns(engine[`${stem}_max_turns`]),
    };
  } catch {
    return none;
  }
}

// ---------------------------------------------------------------------------
// Backend selection (issue #2003) — CLI vs API execution backend
// ---------------------------------------------------------------------------

/**
 * Read path candidates from the explicitly delimited resolver section of the
 * combined CLI probe. Version output is untrusted for parsing purposes: update
 * notices can contain path-like URLs or filenames, so shape-based inference
 * must never allow lines after the sentinel to become executable candidates.
 *
 * Pure/side-effect-free so it can be unit tested directly against
 * synthetic multi-line `where` output without spawning anything.
 *
 * @param {string} raw
 * @returns {string[]} Leading path-like lines, in original order.
 */
export function parseProbeOutput(raw) {
  const lines = String(raw ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const boundary = lines.indexOf(CLI_PROBE_OUTPUT_SENTINEL);
  if (boundary < 0) return [];
  return lines
    .slice(0, boundary)
    .filter((line) => line.includes("/") || line.includes("\\"));
}

/**
 * Pick the best resolved `claude` executable path out of the candidate
 * path-like lines produced by `parseProbeOutput()` (issue #2741).
 *
 * On Windows, prefers a candidate with a recognized spawnable extension
 * (`WINDOWS_SPAWNABLE_EXTENSIONS`) over an extensionless one — `where`
 * matches bare filenames as well as PATHEXT-suffixed ones, and an
 * npx-transient shim directory can contain both an extensionless POSIX
 * shell script and a `.cmd`/`.ps1` sibling generated by npm's cross-platform
 * shim generator. If every candidate is extensionless, checks the same
 * directory for a `.cmd`/`.exe`/`.bat`/`.com` sibling with the same base
 * name before giving up and returning the bare match as-is.
 *
 * On POSIX, `command -v` returns a single resolvable path directly usable
 * by `spawnSync(shell:false)` (POSIX `execve` honors the shebang line), so
 * no extension preference is needed.
 *
 * @param {string[]} pathLines
 * @returns {string|null}
 */
export function selectResolvedCliPath(
  pathLines,
  { platform = process.platform, existsImpl = existsSync } = {},
) {
  if (pathLines.length === 0) return null;
  if (platform !== "win32") return pathLines[0];

  const withExt = pathLines.find((line) =>
    WINDOWS_SPAWNABLE_EXTENSIONS.has(extname(line).toLowerCase()),
  );
  if (withExt) return withExt;

  const bare = pathLines[0];
  const dir = dirname(bare);
  const base = basename(bare);
  for (const ext of [".cmd", ".exe", ".bat", ".com"]) {
    const candidate = join(dir, `${base}${ext}`);
    if (existsImpl(candidate)) return candidate;
  }
  return bare;
}

/**
 * Resolve an npm-generated Windows command shim to the native executable it
 * delegates to. This keeps shell:false and argv-array isolation intact instead
 * of interpolating untrusted command arguments into cmd.exe.
 */
export function resolveDirectCliExecutable(
  cliPath,
  {
    platform = process.platform,
    existsImpl = existsSync,
    readImpl = readFileSync,
  } = {},
) {
  if (!cliPath || platform !== "win32") return cliPath || null;
  const extension = extname(cliPath).toLowerCase();
  if (extension === ".exe" || extension === ".com") return cliPath;
  if (extension !== ".cmd" && extension !== ".bat") return null;

  try {
    const shim = readImpl(cliPath, "utf-8");
    // npm emits several equivalent native-target wrappers. Only accept a
    // bounded %dp0%-relative .exe/.com target; never evaluate batch syntax.
    const directMatch = shim.match(
      /(?:^|\r?\n)\s*"%(?:~)?dp0%?[\\/]([^"\r\n]+\.(?:exe|com))"\s+%\*\s*(?:\r?\n|$)/im,
    );
    const variableMatch = shim.match(
      /(?:^|\r?\n)\s*set\s+"[^"=]+=%(?:~)?dp0%?[\\/]([^"\r\n]+\.(?:exe|com))"[\s\S]*?\r?\n\s*"%[^"\r\n]+%"\s+%\*\s*(?:\r?\n|$)/im,
    );
    const match = directMatch || variableMatch;
    if (!match) return null;
    const pathApi = platform === "win32" ? win32Path : { join, dirname };
    const target = pathApi.join(pathApi.dirname(cliPath), ...match[1].split(/[\\/]+/));
    return existsImpl(target) ? target : null;
  } catch {
    return null;
  }
}

/**
 * Probe whether the Claude Code CLI (`claude`) is present and responds on
 * this machine, so `forgedock run` can drive it directly instead of
 * requiring a separate, billable ANTHROPIC_API_KEY.
 *
 * Deliberately runs a single command *string* through a shell (via
 * `execSync`) rather than `execFileSync("claude", [...])` or a no-shell
 * `spawnSync`. On Windows, `claude` may be installed as a `claude.cmd`
 * shim, or present only as an npx-transient shim (an extensionless script
 * in a `_npx` cache directory, reachable only via the shell-augmented
 * PATH); `execFileSync`/no-shell `spawnSync` do not resolve either case the
 * same way a shell does and throw ENOENT even though the CLI is genuinely
 * runnable (see issue #382 for the `.cmd`-shim regression this originally
 * guarded against, and issue #2741 for the npx-shim case). `execSync`
 * always runs its command through a shell, which resolves both cases
 * correctly on Windows and behaves identically on POSIX.
 *
 * issue #2741 — probe/invocation asymmetry fix: this probe now does double
 * duty. In a single `execImpl` call (so per-cwd caching below still pays
 * the probe cost exactly once — existing tests assert this), it both
 * verifies `claude --version` responds AND captures the shell-resolved
 * absolute path (`where claude` on Windows / `command -v claude` on POSIX)
 * that made that resolution possible. That resolved path is cached
 * alongside `available` and exposed via `resolveClaudeCliBinary()` below,
 * so `runCliBackend()`'s production call site can spawn the *exact* binary
 * this probe validated — with `shell:false` — instead of a bare `"claude"`
 * name that the no-shell OS exec-path search may fail to resolve the same
 * way. The two commands are chained with `&&` (path-resolution failure
 * short-circuits the whole probe as "unavailable") rather than run
 * independently: an environment where `claude` only resolves as an
 * unlocatable shell alias/function (no path lookup, `--version` succeeds
 * anyway) was never actually spawnable via `spawnSync` in the first place,
 * so treating that as "unavailable" here is consistent with what
 * `runCliBackend()` can actually do with it.
 *
 * Bounded by CLI_PROBE_TIMEOUT_MS so a hung or misbehaving `claude` binary
 * can never make backend resolution (and therefore --dry-run, or the start
 * of a live run) hang indefinitely. Any failure — not installed, not on
 * PATH, times out, non-zero exit — is treated as "not available" and never
 * throws; the caller (resolveBackend) falls back to the API backend.
 *
 * Memoized per `cwd` for up to `CLI_AVAILABILITY_CACHE_TTL_MS` (see
 * `cliAvailabilityCache` above, issues #2011, #2057, #2058) — the first call
 * for a given `cwd` pays the probe cost; every subsequent call for that same
 * `cwd` within the TTL window returns the cached result instantly, with no
 * new child process spawned. Once the TTL elapses the entry is treated as
 * absent and re-probed, and the cache never grows past
 * `CLI_AVAILABILITY_CACHE_MAX_SIZE` distinct `cwd` entries (oldest evicted
 * first).
 *
 * @param {string} [cwd] - Working directory for the probe (default cwd).
 * @param {object} [opts]
 * @param {typeof execSync} [opts.execImpl] - Test seam only — production
 *   callers must never override this; built-in ESM modules like
 *   `node:child_process` export non-configurable bindings that `node:test`'s
 *   `mock.method` cannot redefine, so tests inject a stub here directly
 *   instead. Mirrors the existing `bin` test-seam parameter on
 *   `runCliBackend()`.
 * @returns {boolean}
 */
export function isClaudeCliAvailable(
  cwd = process.cwd(),
  { execImpl = execSync, platform = process.platform, existsImpl = existsSync } = {},
) {
  const cached = cliAvailabilityCache.get(cwd);
  if (cached && Date.now() - cached.cachedAt < CLI_AVAILABILITY_CACHE_TTL_MS) {
    return cached.available;
  }
  const resolveCmd = process.platform === "win32" ? "where claude" : "command -v claude";
  let available;
  let cliPath = null;
  let version = null;
  const probe = (timeout) => execImpl(
    `${resolveCmd} && echo ${CLI_PROBE_OUTPUT_SENTINEL} && claude --version`,
    { cwd, stdio: ["ignore", "pipe", "ignore"], encoding: "utf-8", timeout },
  );
  let raw;
  try {
    try {
      raw = probe(CLI_PROBE_TIMEOUT_MS);
    } catch (err) {
      if (!isProbeTimeout(err)) throw err;
      raw = probe(CLI_PROBE_TIMEOUT_MS * CLI_PROBE_RETRY_FACTOR); // #5844: one longer retry under host load
    }
    available = true;
    cliPath = selectResolvedCliPath(parseProbeOutput(raw), { platform, existsImpl });
    version = parseCliVersion(raw);
    cliProbeTimeouts.delete(cwd);
  } catch (err) {
    available = false;
    if (isProbeTimeout(err)) {
      // #5844: still timed out: not evidence of absence, so no negative cache entry
      cliProbeTimeouts.add(cwd);
      cliAvailabilityCache.delete(cwd);
      return false;
    }
    cliProbeTimeouts.delete(cwd);
  }
  // Re-inserting an existing key moves it to the end of Map's iteration
  // order (delete+set), so eviction below always drops the true oldest
  // entry — whether "oldest" means "never refreshed" or "not refreshed in
  // the longest time."
  cliAvailabilityCache.delete(cwd);
  cliAvailabilityCache.set(cwd, { available, cliPath, version, cachedAt: Date.now() });
  if (cliAvailabilityCache.size > CLI_AVAILABILITY_CACHE_MAX_SIZE) {
    const oldestKey = cliAvailabilityCache.keys().next().value;
    cliAvailabilityCache.delete(oldestKey);
  }
  return available;
}

// Minimum `claude` CLI versions that accept the print-mode flags (forge#3589).
// `--max-turns` is intentionally absent from `claude --help`, so support is
// gated on the cached `claude --version` probe, never on help-text scraping.
const CLI_MIN_VERSION_MODEL_FLAG = [1, 0, 0];
const CLI_MIN_VERSION_MAX_TURNS_FLAG = [1, 0, 0];
// forge#4065: minimal phase sessions. Conservative floor: the oldest version
// known to accept `--strict-mcp-config`, `--mcp-config` and
// `--disable-slash-commands` together. Unparseable/older => flags omitted.
const CLI_MIN_VERSION_MINIMAL_SESSION = [2, 1, 296];

// Phase commands whose spec never invokes `Skill(...)`; only these run with
// `--disable-slash-commands` (spec-coverage test enforces the invariant).
export const SKILL_FREE_PHASE_COMMANDS = Object.freeze(["work-on/investigate", "work-on/close"]);

// Engine phase commands (mirrors PHASES in bin/engine/phases.mjs; a test enforces it). Only these
// get the minimal-session group: other `forgedock run` commands (qa-sweep, analytics, geo-audit,
// autopilot) may need the operator's MCP servers and skills.
export const ENGINE_PHASE_COMMANDS = Object.freeze([
  "work-on/investigate", "work-on/decompose", "work-on/build", "work-on/review", "work-on/remediate", "work-on/close",
]);

const MINIMAL_SESSION_MCP_CONFIG = '{"mcpServers":{}}';

/**
 * Extract a `major.minor.patch` version from probe output (the text after the
 * probe sentinel when present, else the whole string). Bounded, linear regex.
 *
 * @param {string} raw
 * @returns {number[]|null}
 */
export function parseCliVersion(raw) {
  const text = String(raw ?? "");
  const idx = text.indexOf(CLI_PROBE_OUTPUT_SENTINEL);
  const tail = idx >= 0 ? text.slice(idx + CLI_PROBE_OUTPUT_SENTINEL.length) : text;
  const m = /(\d{1,4})\.(\d{1,4})\.(\d{1,4})/.exec(tail.slice(0, 512));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function versionAtLeast(version, min) {
  if (!Array.isArray(version)) return false;
  for (let i = 0; i < 3; i++) {
    if (version[i] !== min[i]) return version[i] > min[i];
  }
  return true;
}

/**
 * Which print-mode flags the installed `claude` CLI supports, derived from the
 * cached `--version` probe. Unparseable version or unavailable CLI means
 * unsupported (flags omitted).
 *
 * @param {string} [cwd]
 * @param {object} [opts] - Forwarded to `isClaudeCliAvailable()` (test seams).
 * @returns {{model: boolean, maxTurns: boolean, strictMcp: boolean, disableSlash: boolean}}
 */
export function getClaudeCliCapabilities(cwd = process.cwd(), opts = {}) {
  isClaudeCliAvailable(cwd, opts);
  const version = cliAvailabilityCache.get(cwd)?.version ?? null;
  return {
    model: versionAtLeast(version, CLI_MIN_VERSION_MODEL_FLAG),
    maxTurns: versionAtLeast(version, CLI_MIN_VERSION_MAX_TURNS_FLAG),
    strictMcp: versionAtLeast(version, CLI_MIN_VERSION_MINIMAL_SESSION),
    disableSlash: versionAtLeast(version, CLI_MIN_VERSION_MINIMAL_SESSION),
  };
}

/**
 * Build the minimal-session argv group (forge#4065): no operator MCP servers
 * and, for Skill-free phases only, no slash-command/skill listing. Operator
 * settings are deliberately NOT skipped (the CLI setting-sources flag is not passed) so
 * ForgeDock's user-scope PreToolUse/SubagentStop hooks keep running.
 * Non-engine commands, `FORGEDOCK_FULL_SESSION=1` (exactly) or an unsupported CLI yield `[]`.
 *
 * @param {string} commandName
 * @param {{strictMcp: boolean, disableSlash: boolean}} caps
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string[]}
 */
export function buildMinimalSessionFlags(commandName, caps, env = process.env) {
  if (env?.FORGEDOCK_FULL_SESSION === "1" || !caps) return [];
  const name = String(commandName ?? "").trim().replace(/^\/+/, "").replace(/\.md$/i, "");
  if (!ENGINE_PHASE_COMMANDS.includes(name)) return [];
  const flags = [];
  if (caps.strictMcp) flags.push("--strict-mcp-config", "--mcp-config", MINIMAL_SESSION_MCP_CONFIG);
  if (caps.disableSlash && SKILL_FREE_PHASE_COMMANDS.includes(name)) flags.push("--disable-slash-commands");
  return flags;
}

/**
 * Lean-path (#4081) minimal session flags: reuses the #4065 capability probe. Every phase is Skill-free, so slash
 * commands are off too; user-scope settings and hooks still load. Unsupported CLI or FORGEDOCK_FULL_SESSION=1 yields [].
 */
export function buildLeanSessionFlags(caps, env = process.env) {
  // Same group as the Skill-free engine phases (no MCP, no slash commands). Operator settings stay loaded so the
  // user-scope safety hooks keep running, exactly like #4077.
  return buildMinimalSessionFlags("work-on/investigate", caps, env);
}

/**
 * Read-only reviewer tools (#4081): only Read, Grep and Glob. Uses `--tools` where the capability probe says the
 * CLI is recent enough, else denies the mutating tools with `--disallowedTools`.
 */
export function buildReadOnlyToolFlags(caps) {
  return caps?.strictMcp
    ? ["--tools", "Read,Grep,Glob"]
    : ["--disallowedTools", "Bash", "Edit", "Write", "MultiEdit", "NotebookEdit"];
}

/**
 * Return the exact absolute `claude` executable path that
 * `isClaudeCliAvailable()` validated for `cwd` (issue #2741), ensuring the
 * probe/cache is populated or refreshed first. This is what closes the
 * probe/invocation asymmetry: `runCommand()`'s production call site passes
 * this resolved path as `runCliBackend()`'s `bin` argument instead of the
 * bare `"claude"` default, so the invocation spawns the identical binary
 * the probe already confirmed responds — with `shell:false` preserved
 * throughout (see the SECURITY note on `runCliBackend()` below).
 *
 * @param {string} [cwd] - Working directory for the probe (default cwd).
 * @param {object} [opts] - Forwarded to `isClaudeCliAvailable()` (e.g.
 *   `execImpl` test seam).
 * @returns {string|null} Absolute resolved path, or `null` when the CLI is
 *   unavailable or no path-like line could be parsed from the probe output
 *   (falls back to the bare `"claude"` name at the call site in that case).
 */
export function resolveClaudeCliBinary(cwd = process.cwd(), opts = {}) {
  isClaudeCliAvailable(cwd, opts);
  let cliPath = cliAvailabilityCache.get(cwd)?.cliPath ?? null;
  if (!cliPath) return null;

  const existsImpl = opts.existsImpl ?? existsSync;
  try {
    if (existsImpl(cliPath)) {
      const executable = resolveDirectCliExecutable(cliPath, { ...opts, existsImpl });
      if (executable) return executable;
    }
  } catch {
    // Treat an unverifiable cached path as stale and make one bounded refresh.
  }

  cliAvailabilityCache.delete(cwd);
  isClaudeCliAvailable(cwd, opts);
  cliPath = cliAvailabilityCache.get(cwd)?.cliPath ?? null;
  if (!cliPath) return null;
  try {
    return existsImpl(cliPath)
      ? resolveDirectCliExecutable(cliPath, { ...opts, existsImpl })
      : null;
  } catch {
    return null;
  }
}

/**
 * Invoke the CLI with one recovery attempt for a path that disappeared after
 * resolution. The availability cache is intentionally retained, so only an
 * observed ENOENT triggers a fresh resolution.
 */
export function runCliWithStalePathRecovery({
  backend,
  cwd,
  bin,
  cliOptions,
  runCliFn = runCliBackend,
  resolveCliFn = resolveClaudeCliBinary,
}) {
  try {
    return runCliFn({ ...cliOptions, bin });
  } catch (error) {
    if (backend !== "auto" || error?.code !== "ENOENT") throw error;
    const freshBin = resolveCliFn(cwd);
    if (!freshBin) throw error;
    return runCliFn({ ...cliOptions, bin: freshBin });
  }
}

/**
 * Check whether the configured execution backend is locally usable without
 * making a paid model request. CLI checks reuse the production resolver;
 * API checks verify that a key is configured, not that the key is accepted.
 */
export function checkExecutionBackend({
  env = process.env,
  requested = env.FORGEDOCK_BACKEND || "auto",
  cwd = process.cwd(),
  apiKey = env.ANTHROPIC_API_KEY,
  resolveCliFn = resolveClaudeCliBinary,
  spawnImpl = spawnSync,
  apiApproved = isApiBackendApproved({ cwd, env }),
  sdkAvailableFn = () => {
    try {
      createRequire(import.meta.url).resolve("@anthropic-ai/sdk");
      return true;
    } catch {
      return false;
    }
  },
} = {}) {
  if (!VALID_BACKENDS.has(requested)) {
    return { ready: false, backend: requested, reason: "invalid-backend" };
  }

  if (isOpenCodeRuntime(env)) {
    return { ready: false, backend: "opencode", reason: "native-opencode-required" };
  }

  if (requested !== "api") {
    const cliPath = resolveCliFn(cwd);
    if (cliPath) {
      const result = spawnImpl(cliPath, ["--version"], {
        cwd,
        shell: false,
        encoding: "utf-8",
        timeout: CLI_PROBE_TIMEOUT_MS,
      });
      if (!result?.error && result?.status === 0) {
        return { ready: true, backend: "cli", reason: "resolved-cli" };
      }
    }
    // #4257: auto never crosses to the paid API backend without the owner's opt-in.
    if (requested === "cli" || !apiApproved) {
      return { ready: false, backend: "cli", reason: "cli-unavailable" };
    }
  }

  if (apiKey && sdkAvailableFn()) {
    return { ready: true, backend: "api", reason: "api-key-and-sdk-configured" };
  }
  if (apiKey) return { ready: false, backend: "api", reason: "api-sdk-missing" };
  return { ready: false, backend: "api", reason: "api-key-missing" };
}

/**
 * Shared backend-resolution primitive (issue #2026) used by both
 * `resolveBackend()` (below, `forgedock run`'s engine ladder — issue #2003)
 * and `resolveEnrichBackend()` (bin/init-enrich.mjs's init-enrichment
 * ladder — issue #2004). Both ladders share the exact same two steps — an
 * explicit override wins outright, otherwise probe the local Claude Code
 * CLI and prefer it when present — but diverge on (a) which override
 * values are valid and whether an invalid one throws or is silently
 * ignored, and (b) what to return when the CLI probe fails (`resolveBackend`
 * falls back to `"api"` only with the owner's opt-in, else `"cli"` (#4257);
 * `resolveEnrichBackend` falls back to `"api"`
 * only if `ANTHROPIC_API_KEY` is set, else `"none"`). Rather than force
 * those into one shape, this shared helper implements exactly the common
 * two steps and defers to a `cliFallback` callback for the diverging tail,
 * and defers override *validation* (throw vs. fall-through) entirely to
 * the caller — this function only performs a membership check, it never
 * throws. This removes the duplicated CLI-probe-and-branch logic while
 * preserving each caller's distinct, already-shipped behavior byte-for-byte.
 *
 * @param {object} opts
 * @param {string} [opts.override] - Pre-validated override value. Returned
 *   as-is when it is a member of `validOverrides`; otherwise ignored (the
 *   caller is responsible for deciding whether an unrecognized value should
 *   throw or fall through — this helper never throws).
 * @param {Set<string>} opts.validOverrides - The set of override values this
 *   caller accepts outright.
 * @param {string} [opts.cwd] - Working directory for the CLI probe.
 * @param {Function} [opts.isCliAvailableFn] - Injectable CLI-presence probe.
 *   Defaults to `isClaudeCliAvailable` (which is itself memoized per `cwd` —
 *   issue #2011). Callers MUST pass this through rather than reimplementing
 *   probing, to preserve that cache.
 * @param {Function} opts.cliFallback - Called (no args) when no valid
 *   override was given AND the CLI probe failed. Must return the caller's
 *   fallback backend value (e.g. `"api"`, or `"api"|"none"` depending on an
 *   API key check).
 * @returns {string} The resolved backend value.
 */
export function resolveBackendLadder({
  override,
  validOverrides,
  cwd = process.cwd(),
  isCliAvailableFn = isClaudeCliAvailable,
  cliFallback,
}) {
  if (override !== undefined && validOverrides.has(override)) return override;
  if (isCliAvailableFn(cwd)) return "cli";
  return cliFallback();
}

/**
 * Resolve which execution backend `runCommand()` should use.
 *
 * Ladder (issue #2003):
 *   1. An explicit `"cli"` or `"api"` request always wins outright — no
 *      probing, no fallback. This is what `--backend cli|api` and
 *      `FORGEDOCK_BACKEND=cli|api` produce.
 *   2. `"auto"` (the default) probes `isClaudeCliAvailable()`: prefers the
 *      CLI backend when a working `claude` install is detected (reuses
 *      whatever credentials the CLI already has — Pro/Max OAuth or a
 *      CLI-managed key — with no ANTHROPIC_API_KEY required). Without a CLI it
 *      falls back to the API backend ONLY when the owner opted in
 *      (`isApiBackendApproved()`, #4257); otherwise it returns `"cli"` and
 *      `runCommand()` fails with a typed `CLI_BACKEND_UNAVAILABLE`. The API
 *      backend is never the implicit default.
 *
 * Delegates its shared "override-or-probe-CLI" shape to
 * `resolveBackendLadder()` (issue #2026) — this function retains its own
 * `VALID_BACKENDS` throw-on-invalid check (NOT shared; see that helper's
 * doc comment) and its own opt-in-gated fallback (`"api"` only when
 * approved — the API key itself is validated lazily downstream, only
 * if/when the api backend is actually selected).
 *
 * @param {object} [opts]
 * @param {string} [opts.requested] - "cli" | "api" | "auto" (default "auto").
 * @param {string} [opts.cwd]       - Working directory for the CLI probe.
 * @param {object} [opts.env]       - Runtime environment used for capability checks.
 * @param {Function} [opts.isCliAvailableFn] - Injectable CLI-presence probe (test seam).
 * @returns {"cli"|"api"}
 */
export function resolveBackend({ requested = "auto", cwd = process.cwd(), env = process.env, isCliAvailableFn = isClaudeCliAvailable } = {}) {
  if (!VALID_BACKENDS.has(requested)) {
    throw new Error(
      `Invalid backend "${requested}". Must be one of: ${[...VALID_BACKENDS].join(", ")}.`,
    );
  }
  assertOpenCodeNativeRuntime({ env, operation: "Claude-backed backend resolution" });
  return resolveBackendLadder({
    override: requested === "auto" ? undefined : requested,
    validOverrides: new Set(["cli", "api"]),
    cwd,
    isCliAvailableFn,
    cliFallback: () => (isApiBackendApproved({ cwd, env }) ? "api" : "cli"),
  });
}

/**
 * Run a command via the local Claude Code CLI instead of the Anthropic SDK
 * (issue #2003's "cli" backend). Shells out to headless print mode
 * (`claude --print "<message>" --dangerously-skip-permissions`), reusing
 * whatever the CLI is already authenticated with — no ANTHROPIC_API_KEY is
 * read or required anywhere on this path.
 *
 * SECURITY — argv array, NEVER `shell: true`: `userMessage` is built from
 * `buildUserMessage(commandName, args)`, and `args` originates from
 * user-supplied CLI arguments to `forgedock run <command> <args...>` — it is
 * untrusted input from this function's point of view. `spawnSync("claude",
 * [...argv], { shell: false (default) })` passes each argument as a discrete,
 * unparsed argv element: the target process receives `userMessage` as one
 * literal string, with no shell ever tokenizing or expanding it, so shell
 * metacharacters (`$(...)`, backticks, `;`, `&&`, `|`, `!`) inside it cannot
 * trigger command injection. An earlier version of this function built a
 * shell command *string* (`claude --print "<quoted message>" ...`) run via
 * `spawnSync(command, { shell: true })` with hand-rolled quoting
 * (backslash/double-quote escaping only) — that does NOT neutralize
 * `$(...)`/backtick/`!` expansion inside POSIX double quotes and was an
 * exploitable injection (verified: a crafted `userMessage` could execute
 * arbitrary shell commands with this process's privileges). Do not
 * reintroduce `shell: true` or string-command interpolation here.
 *
 * Windows npm `.cmd`/`.bat` shims cannot be launched by Node with
 * `shell:false`. `resolveDirectCliExecutable()` therefore parses only the
 * strict npm-shim form that delegates directly to a native `.exe`/`.com` and
 * returns that trusted target. Unknown batch scripts fail closed instead of
 * requiring cmd.exe interpolation of the untrusted user message.
 *
 * CORRECTED (issue #2741): the claim that a bare `"claude"` name resolves
 * via "spawnSync's own PATH/PATHEXT resolution" was overconfident and
 * false for an npx-transient shim (an extensionless script living in a
 * `_npx` cache directory rather than a stable PATH entry with a registered
 * PATHEXT extension) — `spawnSync(shell:false)` resolves a bare command
 * name via the OS's own exec-path search, which does not carry the same
 * shell/PATHEXT semantics `isClaudeCliAvailable()`'s shell-based probe
 * uses, and ENOENTs on that shim even though the probe reports the CLI
 * available. The fix is NOT `shell: true` (would reopen the injection hole
 * above); it is resolving the *exact* absolute path the probe validated
 * once, via `resolveClaudeCliBinary()`, and passing that resolved path as
 * `bin` — `spawnSync(shell:false)` launches an already-fully-resolved
 * native executable path (including the target extracted from a recognized
 * npm shim) without needing any further PATH/PATHEXT
 * resolution of its own. See `isClaudeCliAvailable()`/
 * `resolveClaudeCliBinary()` above for how that resolution happens.
 *
 * `--dangerously-skip-permissions` mirrors the established headless-CI
 * invocation pattern already documented in docs/CI.md and
 * templates/workflows/forgedock-review.yml: without it, the CLI would block
 * on an interactive permission prompt that a headless caller can never
 * answer, hanging until FORGEDOCK_CLI_TIMEOUT_MS/DEFAULT_CLI_TIMEOUT_MS
 * kills it.
 *
 * SYSTEM PROMPT / COMMAND SPEC DELIVERY (issue #2019): `systemPrompt` (built
 * by `buildCliSystemPrompt(spec)` — see below) is written to a private
 * temp file and forwarded via `--append-system-prompt-file <path>`, NOT
 * passed inline as a `--system-prompt`/`--append-system-prompt` argv string.
 * Two reasons this matters:
 *   1. Size: a command spec like `commands/work-on.md` is 100+ KB, and the
 *      full `commands/*.md` corpus is over 1MB. Windows' CreateProcess has a
 *      ~32K character command-line limit; spawnSync here uses `shell: false`
 *      so it hits that OS-level argv limit directly. A file path is always
 *      short regardless of spec size.
 *   2. Semantics: `--append-system-prompt-file` *appends* to the CLI's own
 *      default system prompt (tool descriptions, environment info, etc.),
 *      matching how a real `/work-on` slash-command invocation inside Claude
 *      Code behaves — the ForgeDock spec augments the CLI's native
 *      capabilities rather than replacing them. `--system-prompt-file` would
 *      instead *replace* the CLI's default prompt entirely, which would
 *      strip the CLI of its own operating instructions.
 * The temp file lives in a per-call `mkdtempSync` directory and is always
 * removed in a `finally` block, covering the timeout/spawn-error/non-zero-exit
 * paths as well as the success path.
 *
 * Model selection is intentionally NOT forwarded to the CLI in this first
 * increment — the CLI backend uses whatever model the `claude` CLI itself is
 * configured for. `opts.model`/FORGEDOCK_MODEL only affects the API backend.
 *
 * Token usage: the invocation requests `--output-format json`, and on a
 * successful exit the captured stdout is parsed as the CLI's single-result
 * JSON envelope. When parsing succeeds and the envelope carries a `usage`
 * object, it is normalized to the same shape the API backend returns
 * (`{input_tokens, output_tokens, cache_creation_input_tokens,
 * cache_read_input_tokens}`, each field `?? 0`). When the output isn't valid
 * JSON (older CLI versions, or a CLI that ignores `--output-format`) or the
 * envelope has no `usage` field, this degrades gracefully to `usage: null`
 * (an already fully-supported value throughout renderSummaryCard/renderDryRun)
 * — this parsing never throws on the success path.
 *
 * @param {object} opts
 * @param {{path: string, name: string, content: string}} opts.spec
 * @param {string} opts.userMessage
 * @param {string} [opts.systemPrompt] - CLI-appropriate system prompt (see
 *   `buildCliSystemPrompt`), forwarded via `--append-system-prompt-file`.
 *   Omitted/empty is tolerated (no flag is added) so existing callers that
 *   have not been updated yet do not break, but production callers should
 *   always supply it — see issue #2019.
 * @param {string[]} [opts.args]
 * @param {string} opts.cwd
 * @param {{log: Function, error?: Function}} [opts.logger]
 * @param {string} [opts.bin] - Executable to invoke (default "claude").
 *   UPDATED (issue #2741): the real production caller (`runCommand()`
 *   below) now deliberately passes `resolveClaudeCliBinary(cwd) ?? "claude"`
 *   here — a pre-resolved absolute path, not the bare default — to close
 *   the probe/invocation asymmetry described on `isClaudeCliAvailable()`
 *   above. The bare `"claude"` default remains purely a fallback for that
 *   production call site (when resolution genuinely finds nothing) and a
 *   test seam: tests still point this at a controlled fake binary instead
 *   of either invoking the real `claude` CLI (slow, non-deterministic, real
 *   side effects) or fighting platform-specific PATH-resolution semantics
 *   to shim "claude" itself (Windows resolves a bare executable name via
 *   the *calling* process's search path at the OS level, which is not
 *   reliably overridable per-call from within the same process).
 * @param {Function} [opts.spawnFn] - Injectable replacement for
 *   `child_process.spawnSync` (default `spawnSync`). Test seam only —
 *   production callers must never override this. Mirrors the identical
 *   `spawnFn` seam on `bin/init-enrich-cli.mjs`'s `enrich()` (issue #2033):
 *   both functions spawn the local `claude` CLI in headless print mode, so
 *   sharing the same seam shape lets tests exercise both with equivalent
 *   fixtures and makes future divergence between the two easier to catch.
 *   This is additive to the existing `bin` override seam above — tests may
 *   still use a real fake-binary-on-disk + real `spawnSync` (the original
 *   seam), or fully mock the call via `spawnFn` (no fake binary needed).
 * @returns {{status: string, command: string, iterations: number, stopReason: string, usage: ({input_tokens: number, output_tokens: number, cache_creation_input_tokens: number, cache_read_input_tokens: number}|null), model: string, backend: "cli"}}
 */

// Diagnostic-only bound on each logged argv element (see sanitizeArgvForLog
// below) — independent of DEFAULT_SPAWN_MAX_BUFFER_BYTES, which governs the
// actual child process's stdout/stderr capture, not this summary string.
const MAX_LOGGED_ARGV_ELEMENT_LEN = 200;

// Diagnostic-only bound on the captured-output excerpt embedded directly in
// a CLI_BACKEND_FAILED error message (forge#2355). Deliberately much larger
// than MAX_LOGGED_ARGV_ELEMENT_LEN (200 chars) — that bound exists to keep a
// single argv element's *summary* short, but a truncated-to-200-chars
// captured-output excerpt would defeat the point of this fix (the whole goal
// is to give an operator reading the persisted `~/.forge/runs/*.jsonl`
// run-log enough of the CLI's actual failure text to diagnose it without
// re-running). 4000 chars is generous enough to carry a real stack
// trace/error while still bounding JSONL run-log line growth for very
// verbose CLI failures (issue #2355 AC4).
const MAX_LOGGED_OUTPUT_EXCERPT_LEN = 4000;

/**
 * Escape control/bidi-override characters and cap length, without joining
 * multiple elements. Shared core of `sanitizeArgvForLog` (which maps this
 * over an argv array with a small per-element bound) and
 * `sanitizeOutputExcerptForLog` (which applies it once to a full captured
 * stdout+stderr blob with a much larger bound) — both need the identical
 * escaping and surrogate-pair-safe truncation behavior hardened across
 * #2277/#2292/#2293; extracting it here keeps that behavior in one place
 * instead of duplicating it per bound.
 *
 * @param {string} str
 * @param {number} maxLen
 * @returns {string}
 */
function sanitizeAndCap(str, maxLen) {
  // eslint-disable-next-line no-control-regex -- intentional: neutralizing C0/DEL/C1 control chars and Unicode bidi-override/format chars is the point of this function
  const escaped = str.replace(/[\x00-\x1F\x7F-\x9F\u202A-\u202E\u2066-\u2069]/g, (ch) => {
    const code = ch.charCodeAt(0);
    return code <= 0xff ? `\\x${code.toString(16).padStart(2, "0")}` : `\\u${code.toString(16).padStart(4, "0")}`;
  });
  if (escaped.length <= maxLen) return escaped;
  // `.slice()` counts UTF-16 code units, not Unicode code points. If the cut
  // lands between a high surrogate (\uD800-\uDBFF) and its paired low
  // surrogate (\uDC00-\uDFFF) — e.g. an astral-plane emoji straddling the
  // boundary — a plain slice bisects the pair and leaves a lone/unpaired
  // surrogate at the tail, which can render as U+FFFD or otherwise
  // mis-encode downstream (#2293). Trim one additional unit in that case so
  // the cut never lands mid-pair.
  let cutLen = maxLen;
  const lastCode = escaped.charCodeAt(cutLen - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) cutLen -= 1;
  return `${escaped.slice(0, cutLen)}…[truncated, ${escaped.length} chars]`;
}

/**
 * Build a safe-for-logs/error-messages summary of a CLI argv array.
 *
 * `cliArgs` (see `runCliBackend` below) includes `userMessage` verbatim, and
 * `userMessage` is built from untrusted third-party content (issue/PR bodies
 * fetched via `gh` — see the SECURITY note in `bin/engine.mjs`). The
 * non-zero-exit diagnostic added in #2258 embeds `cliArgs.join(" ")` directly
 * into a thrown `Error.message`, which `bin/forgedock.mjs`'s `run-issue` case
 * later writes verbatim to stderr (`process.stderr.write(err.message)`) — so
 * a crafted issue/PR body could otherwise inject raw ANSI escape sequences or
 * newline-heavy content into operator-visible CI/terminal logs, or simply
 * balloon log size with an arbitrarily large body (#2277).
 *
 * This function is used ONLY to build the human-readable diagnostic string —
 * it must NEVER be applied to the actual `cliArgs` array passed to `spawnFn`,
 * which must remain byte-exact for the real invocation. It intentionally
 * keeps (rather than removes) the argv/cwd context: that context is exactly
 * what #2258 added to fix a prior defect where a real CLI failure produced a
 * diagnostic pointing at output that didn't exist. The goal here is to bound
 * and neutralize each element, not to delete the context.
 *
 * - Control characters (`\x00`-`\x1F`, `\x7F`-`\x9F` — C0/DEL and C1) are
 *   escaped to a visible `\xHH` form, neutralizing ANSI escape sequences and
 *   log-line spoofing.
 * - Unicode bidirectional-override/format characters (`‪`-`‮`
 *   LRE/RLE/PDF/LRO/RLO and `⁦`-`⁩` LRI/RLI/FSI/PDI) are escaped to
 *   a visible `\uHHHH` form, neutralizing visual reordering of the diagnostic
 *   line in terminals/log viewers that render bidi controls (#2292).
 * - Each element is independently truncated to `MAX_LOGGED_ARGV_ELEMENT_LEN`
 *   characters, with an explicit `…[truncated, N chars]` marker appended
 *   when truncation occurs, so log growth is bounded regardless of how large
 *   the untrusted `userMessage` is.
 *
 * @param {string[]} cliArgs
 * @returns {string} space-joined, sanitized argv summary
 */
export function sanitizeArgvForLog(cliArgs) {
  return cliArgs.map((arg) => sanitizeAndCap(String(arg), MAX_LOGGED_ARGV_ELEMENT_LEN)).join(" ");
}

/**
 * Build a safe-for-error-messages excerpt of the CLI's captured stdout+stderr
 * output, for embedding directly in a CLI_BACKEND_FAILED error's message
 * (forge#2355).
 *
 * Prior to this fix, the non-zero-exit diagnostic only *logged* the captured
 * output (`logger.log(diagnostic)` in `runCliBackend` below) and threw a
 * self-referential message pointing at that log line ("See captured output
 * above."). `logger.log()` writes to the orchestrating process's own
 * console/CI stream, which is never persisted into the durable
 * `~/.forge/runs/*.jsonl` run-log — only the thrown `Error.message` (via
 * `bin/engine.mjs`'s `reason: e.message` / fail-fast `detail` string) reaches
 * that persisted record. As a result, the single dominant engine failure mode
 * (50 of 69 `PHASE_FAILED` events in a 52-run-log audit) carried a reason that
 * pointed at output the run-log never captured, leaving operators nothing to
 * diagnose post-hoc. This function embeds a bounded excerpt of the real
 * output directly in the message instead.
 *
 * `output` is raw, untrusted CLI stdout/stderr — the CLI itself echoes
 * untrusted issue/PR body content it was fed (see the SECURITY note on
 * `sanitizeArgvForLog` above) — so it carries the identical injection risk
 * class already hardened for `argvSummary` across #2277/#2292/#2293. This
 * function reuses the exact same `sanitizeAndCap` escaping/truncation core,
 * just with a much larger bound (`MAX_LOGGED_OUTPUT_EXCERPT_LEN`) appropriate
 * for a diagnostic excerpt rather than a short argv summary.
 *
 * @param {string} output - combined, already-captured stdout+stderr text
 * @returns {string} bounded, sanitized excerpt safe to embed in Error.message
 */
export function sanitizeOutputExcerptForLog(output) {
  return sanitizeAndCap(String(output), MAX_LOGGED_OUTPUT_EXCERPT_LEN);
}

// Shared usage-limit phrasing: detection and reset extraction must agree on it.
const USAGE_LIMIT_PHRASE = "(?:session|weekly|usage) limit";
// `... limit · resets 3pm (Asia/Kolkata)` — capture stops at the zone's `)`.
const USAGE_LIMIT_RESET_PAREN_RE = new RegExp(
  `${USAGE_LIMIT_PHRASE}[^\\n"]*?resets?\\s+([^\\n"]+?\\))`, "i");
// Zone-less fallback: capture to end of line, but never across a quote.
const USAGE_LIMIT_RESET_LINE_RE = new RegExp(
  `${USAGE_LIMIT_PHRASE}[^\\n"]*?resets?\\s+([^\\n"]+?)\\s*$`, "im");
// The two regexes above are polynomial on long no-match lines, so they only
// ever run on a short window per phrase hit (untrusted input can be tens of MB).
const USAGE_LIMIT_SCAN_WINDOW_CHARS = 512;
const USAGE_LIMIT_MAX_PHRASE_HITS = 32;

/** Linear scan for phrase hits; returns at most MAX_PHRASE_HITS newline-cut windows. */
function collectUsageLimitWindows(source) {
  const windows = [];
  const phraseRe = new RegExp(USAGE_LIMIT_PHRASE, "gi");
  let hit;
  while (windows.length < USAGE_LIMIT_MAX_PHRASE_HITS && (hit = phraseRe.exec(source)) !== null) {
    let window = source.slice(hit.index, hit.index + USAGE_LIMIT_SCAN_WINDOW_CHARS);
    const nl = window.indexOf("\n");
    if (nl !== -1) window = window.slice(0, nl);
    windows.push(window);
  }
  return windows;
}

/**
 * True when `text` holds a `limit ... resets ...` clause (the shape the reset
 * extractor needs). Only bounded windows reach the polynomial regexes (#3522).
 */
function hasUsageLimitResetClause(text) {
  if (typeof text !== "string") return false;
  return collectUsageLimitWindows(text).some(
    (w) => USAGE_LIMIT_RESET_PAREN_RE.test(w) || USAGE_LIMIT_RESET_LINE_RE.test(w));
}

/**
 * Parses a `claude --output-format json` single-result envelope from `text`.
 * Returns the parsed object, or `undefined` when `text` is not exactly one
 * JSON object. Never throws.
 */
function parseCliEnvelope(text) {
  if (typeof text !== "string") return undefined;
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) return undefined;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Detects whether a failed CLI run was a Claude usage/session/weekly limit.
 * Deliberately narrow (forge#3523): the envelope's `api_error` must be
 * `"usage_limit_reached"`, or the envelope must be `is_error: true` with a
 * `result` carrying a full `limit ... resets ...` clause, or (no envelope) the
 * plain combined output must carry that same clause. A bare HTTP 429 (a
 * transient rate limit) or a keyword-only mention is NOT a usage limit; a limit
 * with neither signal is treated as an ordinary failure. `stdout` is parsed
 * ALONE (forge#2422 invariant); never throws.
 *
 * @param {string} stdout - raw stdout of the CLI run
 * @param {string} [output] - combined stdout+stderr, for the plain-text fallback
 * @returns {boolean}
 */
export function detectUsageLimit(stdout, output = "") {
  const env = parseCliEnvelope(stdout);
  if (env) {
    if (env.api_error === "usage_limit_reached") return true;
    return env.is_error === true && hasUsageLimitResetClause(env.result);
  }
  return hasUsageLimitResetClause(output || "");
}

// forge#5168: the claude CLI's own login/authentication failure texts. Literal
// alternatives only (linear on untrusted input).
const AUTH_FAILURE_RE = /Failed to authenticate|authentication_error|OAuth token (?:has )?expired|reached its time limit and cannot be renewed|Invalid API key|Please run \/login/i;

/**
 * Detects whether a failed CLI run was an authentication failure of the claude
 * login (forge#5168): an expired or invalid login is an account condition, not
 * a transient engine error. With an envelope on stdout, it must be
 * `is_error: true` with a `result` naming the failure; without one, the plain
 * combined output must. `stdout` is parsed ALONE (forge#2422); never throws.
 *
 * @param {string} stdout - raw stdout of the CLI run
 * @param {string} [output] - combined stdout+stderr, for the plain-text fallback
 * @returns {boolean}
 */
export function detectAuthFailure(stdout, output = "") {
  const env = parseCliEnvelope(stdout);
  if (env) return env.is_error === true && typeof env.result === "string" && AUTH_FAILURE_RE.test(env.result);
  // forge#5762: a JSON envelope cut off before `result` is not evidence of a login failure.
  if (typeof stdout === "string" && stdout.trimStart().startsWith("{")) return false;
  return typeof output === "string" && AUTH_FAILURE_RE.test(output);
}

const MAX_CLI_RESULT_LEN = 500;
/** forge#5762: masks credential-looking tokens before CLI text is stored in a lane or run log. */
export function redactCliText(text) {
  return String(text)
    .replace(/\b(?:sk|pk)-[A-Za-z0-9_-]{8,}/g, "[redacted]")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+\/=-]{8,}/gi, "$1 [redacted]")
    .replace(/\b((?:access|refresh|oauth|api)[_-]?(?:token|key)|authorization)(["']?\s*[:=]\s*["']?)[^\s"',}]{6,}/gi, "$1$2[redacted]");
}

/**
 * forge#5762: the facts a failed CLI run reports: `result` and `is_error` (redacted, capped) and whether the CLI never
 * reached the API (`duration_api_ms` 0, read from the raw text when the envelope is cut off). Never throws.
 * @returns {{cliResult?:string, cliIsError?:boolean, cliApiMs?:number, cliTerminalReason?:string, cliSessionId?:string}}
 */
/** #6105: terminal reasons of a session the API cut short (overload, 5xx, stream reset): transient, the session itself is fine to resume. */
const API_TERMINAL_RE = /^(api_error|overloaded(_error)?|server_error|internal_server_error|service_unavailable|stream_(reset|error|interrupted)|connection_(reset|error))$/i;
export const isApiTerminalReason = (r) => typeof r === "string" && API_TERMINAL_RE.test(r.trim());
export function cliFailureFacts(stdout) {
  const env = parseCliEnvelope(stdout);
  const facts = {};
  if (env) {
    if (typeof env.result === "string") facts.cliResult = sanitizeAndCap(redactCliText(env.result), MAX_CLI_RESULT_LEN);
    if (typeof env.is_error === "boolean") facts.cliIsError = env.is_error;
    if (typeof env.duration_api_ms === "number") facts.cliApiMs = env.duration_api_ms;
    if (typeof env.terminal_reason === "string") facts.cliTerminalReason = sanitizeAndCap(env.terminal_reason, 80); // #6105
    if (typeof env.session_id === "string" && /^[A-Za-z0-9._-]{1,128}$/.test(env.session_id)) facts.cliSessionId = env.session_id; // #6105: what `--resume` takes
  } else if (typeof stdout === "string") {
    const m = /"duration_api_ms"\s*:\s*(\d+)/.exec(stdout.slice(0, 4096));
    if (m) facts.cliApiMs = Number(m[1]);
  }
  return facts;
}

/**
 * Best-effort extraction of a Claude CLI session-limit reset time from
 * captured stdout/stderr (forge#2241). The CLI's own session-limit message
 * looks like `You've hit your session limit · resets 12:50am (Asia/Calcutta)`
 * — when present, this lets a non-zero-exit CLI_BACKEND_FAILED surface *when*
 * the quota resets instead of forcing a human to read raw logs (issue #2241
 * AC3). Deliberately narrow and case-insensitive: anchored on the literal
 * "session limit" phrase plus a trailing "resets ..." clause, so it can never
 * misattribute an unrelated crash's output as a reset time (see #2258/#2277/
 * #2292/#2293 — this same diagnostic branch has repeatedly needed defensive
 * narrowing around untrusted CLI output).
 *
 * @param {string} output - combined, already-captured stdout+stderr text
 * @returns {string|undefined} the reset-time text (trimmed), or undefined if
 *   no session-limit pattern was found — callers must not fabricate a value
 *   when this returns undefined.
 */
export function extractSessionLimitResetTime(output) {
  if (!output) return undefined;
  // The engine runs phases with `--output-format json`, so the limit message
  // usually arrives inside a one-line JSON envelope. Read the structured
  // `result` text when the whole input parses; otherwise fall back to the raw
  // text. The plain-text captures below never cross a quote or newline, so a
  // JSON-wrapped message cannot swallow the trailing `","type":...` fields.
  const text = parseCliEnvelope(output)?.result ?? output;
  const source = typeof text === "string" ? text : output;
  const windows = collectUsageLimitWindows(source);
  let match = null;
  for (const w of windows) { if ((match = USAGE_LIMIT_RESET_PAREN_RE.exec(w))) break; }
  if (!match) {
    for (const w of windows) { if ((match = USAGE_LIMIT_RESET_LINE_RE.exec(w))) break; }
  }
  if (!match) return undefined;
  // The pool's credential relay says `resets at <ISO>`: return the instant itself, so messages built from it read
  // `resets at <ISO>`, not `resets at at <ISO>` (parseSessionLimitResetEpochMs takes either form).
  const resetAt = match[1].trim().replace(/^at\s+(?=\d{4}-\d{2}-\d{2}T)/i, "");
  if (resetAt.length === 0) return undefined;
  // Security review finding (forge#2241, PR #2323): `resetAt` is extracted
  // from raw, untrusted CLI stdout/stderr — the same `output` that #2277/
  // #2292/#2293 fixed control-char/bidi-override/surrogate-pair injection
  // for in the neighboring CLI_BACKEND_FAILED diagnostic. Route it through
  // the same sanitizeArgvForLog() escaping + length-capping used for
  // argvSummary before it can reach err.resetAt -> the engine-error
  // terminate detail -> operator-visible terminal/CI logs, so this new call
  // site inherits the identical defensive posture instead of reopening that
  // threat model via a fresh, unsanitized path.
  return sanitizeArgvForLog([resetAt]);
}

/**
 * Computes the UTC offset (in ms) `timeZone` observes at `instantMs`, defined
 * such that `wallClockAsUTC = instantMs + offset` — i.e. a positive offset
 * means the zone is ahead of UTC at that instant. Used by
 * `wallTimeInZoneToEpochMs()` below to convert a local wall-clock time back
 * into a real UTC epoch, correctly handling DST for zones that observe it
 * (though the only zone shape actually seen in production CLI output today —
 * `Asia/Calcutta`, a fixed +5:30 IANA link name with no DST — never needs the
 * iteration this enables; the general form is kept so any zone name the CLI
 * reports is handled correctly, not just the one observed so far).
 *
 * @param {number} instantMs - a real UTC epoch instant
 * @param {string} timeZone - IANA zone name (e.g. "Asia/Calcutta")
 * @returns {number} offset in ms
 */
function tzOffsetMsAtInstant(instantMs, timeZone) {
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
  const parts = Object.fromEntries(dtf.formatToParts(new Date(instantMs)).map((p) => [p.type, p.value]));
  const localAsUTC = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  return localAsUTC - instantMs;
}

/**
 * Converts a local wall-clock time `(y, mo, d, h, mi, s)` *in* `timeZone*
 * into the real UTC epoch ms instant it represents. Two-iteration
 * fixed-point refinement using `tzOffsetMsAtInstant()` above — sufficient
 * for every real-world zone (including DST transitions, which shift the
 * offset by at most a couple of hours, well within one refinement step).
 *
 * @returns {number} UTC epoch ms
 */
function wallTimeInZoneToEpochMs(y, mo, d, h, mi, s, timeZone) {
  const naiveUtc = Date.UTC(y, mo - 1, d, h, mi, s);
  let guess = naiveUtc;
  for (let i = 0; i < 2; i++) {
    guess = naiveUtc - tzOffsetMsAtInstant(guess, timeZone);
  }
  return guess;
}

/**
 * Parses the CLI's session-limit reset-time text (forge#2241's
 * `extractSessionLimitResetTime()` output — e.g. `"12:50am (Asia/Calcutta)"`)
 * into a machine-usable UTC epoch ms timestamp (forge#2524 AC5). The CLI only
 * ever reports a bare time-of-day plus an IANA zone name, never a date — the
 * reset is always the *next* occurrence of that wall-clock time from `nowMs`,
 * so this resolves "today" in the target zone and rolls forward one day if
 * that candidate has already passed.
 *
 * Deliberately narrow, mirroring `extractSessionLimitResetTime()`'s own
 * "never fabricate a value" contract: returns `undefined` on any input that
 * doesn't match the exact expected shape, or names a timezone
 * `Intl.DateTimeFormat` doesn't recognize — callers must treat `undefined` as
 * "could not compute a wait duration", never substitute a guessed default.
 *
 * @param {string|undefined} resetAtText - the (already-sanitized) display
 *   string from `extractSessionLimitResetTime()`
 * @param {number} [nowMs] - current time; defaults to `Date.now()`, overridable for tests
 * @returns {number|undefined} UTC epoch ms of the next occurrence of that
 *   wall-clock time in that zone, or `undefined` if unparseable
 */
export function parseSessionLimitResetEpochMs(resetAtText, nowMs = Date.now()) {
  if (!resetAtText) return undefined;
  // The pool's credential relay reports an exact instant: `usage limit hit; resets at 2026-12-15T08:00:00.000Z`
  // (extracted as `at <ISO>`). Only a full UTC ISO-8601 timestamp is accepted.
  const iso = /^(?:at\s+)?(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?Z)$/i.exec(resetAtText.trim());
  if (iso) { const t = Date.parse(iso[1]); return Number.isFinite(t) ? t : undefined; }
  const match = /^(\d{1,2})(?::(\d{2}))?\s*([ap]m)?\s*\(([^)]+)\)\s*$/i.exec(resetAtText.trim());
  if (!match) return undefined;
  const [, hourStr, minuteStr, ampm, timeZone] = match;
  const rawHour = parseInt(hourStr, 10);
  let hour;
  if (ampm) {
    // Reject out-of-range hours BEFORE the `% 12` conversion below — otherwise
    // malformed input like "13:30pm" or "99:30pm" silently aliases to a
    // plausible-but-wrong hour (13 % 12 = 1, 99 % 12 = 3) instead of being
    // rejected, violating this function's own "never fabricate a value"
    // contract. Mirrors the `minute > 59` guard further down.
    if (rawHour < 1 || rawHour > 12) return undefined;
    hour = rawHour % 12;
    if (/pm/i.test(ampm)) hour += 12;
  } else {
    // 24-hour form: minutes are required (a bare "15" is too ambiguous).
    if (minuteStr === undefined || rawHour > 23) return undefined;
    hour = rawHour;
  }
  const minute = minuteStr === undefined ? 0 : parseInt(minuteStr, 10);
  if (!Number.isFinite(hour) || !Number.isFinite(minute) || minute > 59) return undefined;

  let todayParts;
  try {
    const dtf = new Intl.DateTimeFormat("en-US", {
      timeZone, year: "numeric", month: "2-digit", day: "2-digit",
    });
    todayParts = Object.fromEntries(dtf.formatToParts(new Date(nowMs)).map((p) => [p.type, p.value]));
  } catch {
    // Unrecognized IANA zone name — Intl throws a RangeError. Do not fabricate
    // a value; the caller must treat this identically to any other parse failure.
    return undefined;
  }

  const y = +todayParts.year, mo = +todayParts.month, d = +todayParts.day;
  let epoch = wallTimeInZoneToEpochMs(y, mo, d, hour, minute, 0, timeZone);
  // The CLI reports a reset time that is, by definition, in the future
  // relative to when it printed the message — if today's candidate has
  // already passed `nowMs`, the real reset is tomorrow at the same wall-clock time.
  if (epoch <= nowMs) {
    epoch = wallTimeInZoneToEpochMs(y, mo, d + 1, hour, minute, 0, timeZone);
  }
  return epoch;
}

/**
 * Coerce a single CLI-reported `usage.*` field to a finite number, or `0`
 * when it isn't one (forge#2424). `?? 0` only replaces `null`/`undefined` —
 * it does not coerce or reject other non-numeric values (e.g. a string), so
 * a malformed/unexpected field previously flowed through unchanged and later
 * string-concatenated instead of numerically adding in
 * bin/batch-runner.mjs's `tokenCost()` (`input + output`). Applied to all
 * four `usage.*` fields parsed from the CLI's `--output-format json`
 * envelope, which — unlike the API backend's SDK-typed `response.usage` — is
 * arbitrary CLI stdout and must not be trusted to already be well-typed.
 *
 * @param {unknown} value - raw field value from the parsed CLI JSON envelope
 * @returns {number} a finite number, or `0` when `value` is not one
 */
function toFiniteUsageNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/**
 * forge#4129: largest user prompt (UTF-8 bytes) passed as an argv element. Linux caps one argument at
 * MAX_ARG_STRLEN (131072 bytes) and `spawn` throws E2BIG above it; larger prompts go over stdin, which
 * `claude --print` reads when no prompt argument is given.
 */
export const CLI_ARGV_PROMPT_MAX_BYTES = 64 * 1024;

/**
 * forge#4763: Windows CreateProcess caps the WHOLE command line at 32,767 UTF-16 chars (8,191 through a cmd.exe
 * shim), so on win32 the prompt plus every other argument must stay under this conservative bound.
 */
export const CLI_ARGV_PROMPT_MAX_BYTES_WIN32 = 16 * 1024;

/**
 * forge#4763: true when the prompt must go over stdin: prompt bytes plus the other argv bytes exceed the platform bound.
 * Also when the prompt starts with `-` (e.g. a brief opening with `---` front matter): as an argv word the CLI would
 * parse it as an option and exit 1 ("unknown option '---'").
 */
export function promptGoesViaStdin(prompt, otherArgs = [], platform = process.platform) {
  if (/^\s*-/.test(String(prompt ?? ""))) return true;
  const max = platform === "win32" ? CLI_ARGV_PROMPT_MAX_BYTES_WIN32 : CLI_ARGV_PROMPT_MAX_BYTES;
  const rest = platform === "win32" ? otherArgs.reduce((n, a) => n + Buffer.byteLength(String(a), "utf-8") + 1, 0) : 0;
  return Buffer.byteLength(String(prompt ?? ""), "utf-8") + rest > max;
}

/** forge#4129: spawn errnos that fail the same way on every rerun (argv too big, binary missing or not executable). */
/**
 * #5844: true only when `bin` is genuinely absent: a path that does not exist, or a bare name found on no PATH entry
 * (x PATHEXT on win32). Decides whether an ENOENT spawn error is deterministic.
 */
export function spawnTargetMissing(bin, env = process.env, { platform = process.platform, existsImpl = existsSync } = {}) {
  if (typeof bin !== "string" || !bin) return true;
  if (/[\\/]/.test(bin)) return !existsImpl(bin);
  const win = platform === "win32";
  const sepr = win ? ";" : ":";
  const exts = win ? ["", ...(env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)] : [""];
  for (const dir of String(env.PATH ?? env.Path ?? "").split(sepr).filter(Boolean)) {
    for (const ext of exts) if (existsImpl(join(dir, bin + ext))) return false;
  }
  return true;
}
export const DETERMINISTIC_SPAWN_ERRNOS = Object.freeze(["E2BIG", "ENOENT", "EACCES", "ENOEXEC", "ENAMETOOLONG"]);

export function runCliBackend({
  spec,
  userMessage,
  systemPrompt = "",
  args = [],
  cwd,
  logger = console,
  bin = "claude",
  spawnFn = spawnSync,
  model = null,
  maxTurns = null,
  leaseHolder = null,
  sessionFlags = [],
  // #4081: extra argv (e.g. ["--resume", id]) appended verbatim, never dropped by FORGEDOCK_FULL_SESSION.
  extraArgs = [],
  // Core work-on: extra child env (e.g. a per-run TMPDIR) applied last.
  env: extraEnv = null,
}) {
  // forge#3589: opt-in flags, validated again here as defence in depth. Callers
  // (runCommand) are responsible for the version gate. Unset -> argv unchanged.
  const modelFlag = sanitizeCliModel(model);
  const maxTurnsFlag = sanitizeMaxTurns(maxTurns);
  const optionalFlags = [
    ...(modelFlag ? ["--model", modelFlag] : []),
    ...(maxTurnsFlag ? ["--max-turns", String(maxTurnsFlag)] : []),
    // forge#4065: minimal-session group, built by buildMinimalSessionFlags().
    // Re-checked here so FORGEDOCK_FULL_SESSION=1 always wins.
    ...(process.env.FORGEDOCK_FULL_SESSION === "1" || !Array.isArray(sessionFlags)
      ? []
      : sessionFlags.map(String)),
    ...(Array.isArray(extraArgs) ? extraArgs.map(String) : []),
  ];
  const rawTimeout = parseInt(process.env.FORGEDOCK_CLI_TIMEOUT_MS, 10);
  const configuredTimeout = resolveConfiguredCliTimeout(cwd);
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0
    ? rawTimeout
    : configuredTimeout ?? DEFAULT_CLI_TIMEOUT_MS;

  // Write the system prompt (command spec + framing) to a private temp file
  // rather than passing it inline as an argv string — see the SYSTEM PROMPT
  // block comment above for why. The directory is created fresh per call and
  // always removed in `finally`, regardless of how spawnSync exits below.
  //
  // `tmpDir` is declared here (outside `try`) so `finally` below can see it,
  // but the `mkdtempSync`/`writeFileSync` calls themselves now run *inside*
  // the `try` block (issue #2061 — review finding on PR #2060) rather than
  // before it: if either call throws (disk full, EACCES on a locked-down
  // temp dir, etc.), that throw must still be covered by the same `finally`
  // cleanup path, not bypass it. `tmpDir` is assigned immediately after
  // `mkdtempSync` succeeds — before `writeFileSync` runs — so a failure in
  // `writeFileSync` still leaves `tmpDir` set and the already-created
  // directory gets cleaned up.
  // 2026-11-26: a NUL byte in the prompt (from a file read or tool output) made the spawn throw "args[1] must be a string without null bytes"
  // (engine-error, lane held); NULs carry no meaning in a prompt, so they are dropped from both the prompt and the system prompt
  if (typeof userMessage === "string" && userMessage.includes("\0")) userMessage = userMessage.replace(/\0/g, "");
  if (typeof systemPrompt === "string" && systemPrompt.includes("\0")) systemPrompt = systemPrompt.replace(/\0/g, "");
  let tmpDir = null;
  // forge#4129: a prompt over the argv bound is sent on stdin instead of as the `--print` argument.
  // forge#4763: the other argv (flags, system-prompt file path) counts toward the Windows command-line cap.
  const promptViaStdin = promptGoesViaStdin(userMessage, [
    "--print", "--output-format", "json", ...optionalFlags, "--dangerously-skip-permissions",
    ...(systemPrompt ? ["--append-system-prompt-file", join(os.tmpdir(), "forgedock-cli-system-prompt-XXXXXX", "system-prompt.txt")] : []),
  ]);
  const promptArgs = promptViaStdin ? [] : [userMessage];
  let cliArgs = [
    "--print",
    ...promptArgs,
    "--output-format",
    "json",
    ...optionalFlags,
    "--dangerously-skip-permissions",
  ];

  try {
    if (systemPrompt) {
      const createdDir = mkdtempSync(join(os.tmpdir(), "forgedock-cli-system-prompt-"));
      tmpDir = createdDir;
      const systemPromptPath = join(createdDir, "system-prompt.txt");
      writeFileSync(systemPromptPath, systemPrompt, "utf-8");
      cliArgs = [
        "--print",
        ...promptArgs,
        "--output-format",
        "json",
        ...optionalFlags,
        "--append-system-prompt-file",
        systemPromptPath,
        "--dangerously-skip-permissions",
      ];
    }

    // Scrub the Anthropic API key from the child environment. This backend
    // runs with `--dangerously-skip-permissions` (no confirmation gate on any
    // tool call, including bash), and the runner is designed to feed
    // untrusted third-party content (issue/PR bodies via gh) into the model
    // loop — so a prompt-injection payload could otherwise issue a bash
    // command that exfiltrates the key straight out of its own environment.
    // Mirrors the existing scrub in the `run_bash` tool handler below.
    // GH_TOKEN/GITHUB_TOKEN and all other env vars are intentionally left
    // intact — only the Anthropic key is removed.
    const childEnv = withLeaseHolder(withRunTmpdir(withForgedockHome({ ...process.env }), { issue: issueFromArgs(args), cwd }), leaseHolder);
    delete childEnv.ANTHROPIC_API_KEY;
    if (extraEnv && typeof extraEnv === "object") {
      for (const [k, v] of Object.entries(extraEnv)) if (typeof v === "string" && k !== "ANTHROPIC_API_KEY") childEnv[k] = v;
    }

    // No `shell` option (defaults to false): argv is passed as discrete,
    // unparsed elements — see the SECURITY note above. `bin` is expected to
    // already be a fully-resolved absolute path (see `resolveClaudeCliBinary()`
    // and the `opts.bin` doc comment above, issue #2741) — Windows npm shims
    // have already been reduced to their native target, so spawnSync never
    // needs shell/PATHEXT resolution.
    const result = spawnFn(bin, cliArgs, {
      cwd,
      encoding: "utf-8",
      maxBuffer: DEFAULT_SPAWN_MAX_BUFFER_BYTES,
      timeout: timeoutMs,
      env: childEnv,
      ...(promptViaStdin ? { input: String(userMessage) } : {}),
    });

    const stdout = result.stdout ? String(result.stdout) : "";
    const stderr = result.stderr ? String(result.stderr) : "";

    // Same timeout-detection shape as run_bash below: ETIMEDOUT is the
    // authoritative Node-initiated kill signal; the elapsed-time fallback is
    // intentionally omitted here since spawnSync's own `timeout` + ETIMEDOUT is
    // reliable for this single, non-looped invocation.
    const timedOut = result.status === null && result.error?.code === "ETIMEDOUT";
    // forge#4037: only a spawn-stage failure is transient infra. A wall-clock kill leaves evidence that the child ran
    // (a kill signal, a pid, or captured output); an ETIMEDOUT with none of those never started the child.
    const childRan = !!result.signal || (Number.isInteger(result.pid) && result.pid > 0) || (stdout + stderr).trim().length > 0;
    if (timedOut) {
      const timeoutSecs = Math.round(timeoutMs / 1000);
      // forge#2360: spawnSync's `timeout` option kills the child outright on
      // expiry, but any stdout/stderr the CLI had already produced up to
      // that point is still populated on `result` — surface it rather than
      // silently discarding it, mirroring both the `run_bash` timeout path
      // below (which appends its own captured `partial` output) and the
      // sibling `result.status !== 0` branch just below this one (forge#2355
      // / PR #2374), which embeds a bounded/sanitized excerpt of captured
      // output via `sanitizeOutputExcerptForLog()` for the same reason: only
      // `err.message` is persisted into the durable `~/.forge/runs/*.jsonl`
      // run-log (via bin/engine.mjs's `reason: e.message`), never the
      // `logger.log()` call. Reuses the exact same hardened helper — do NOT
      // add a new unsanitized/unbounded path here (this file has 4 prior
      // review findings — #2277, #2292, #2293, #2355 — for that defect
      // class).
      const partial = (stdout + stderr).trim();
      const timeoutError = new Error(
        `claude CLI invocation timed out after ${timeoutSecs}s and was killed. ` +
          `Set FORGEDOCK_CLI_TIMEOUT_MS (ms) to adjust, or use --backend api.` +
          (partial ? ` Partial output: ${sanitizeOutputExcerptForLog(partial)}` : ""),
      );
      if (!childRan) {
        // forge#4021: stable transient-infra class; the engine retries it on a
        // separate bounded counter without consuming a phase attempt.
        timeoutError.code = "CLI_SPAWN_TRANSIENT";
        timeoutError.spawnErrno = "ETIMEDOUT";
        throw timeoutError;
      }
      // forge#4037: the child ran and was killed at the wall-clock limit: a normal, attempt-consuming failure
      // (`cli.timeout`), with usage attached when the CLI had already emitted a parseable envelope.
      timeoutError.code = "CLI_TIMEOUT";
      timeoutError.usage = null;
      try {
        const u = JSON.parse(stdout.trim())?.usage;
        if (u && typeof u === "object") {
          timeoutError.usage = {
            input_tokens: toFiniteUsageNumber(u.input_tokens),
            output_tokens: toFiniteUsageNumber(u.output_tokens),
            cache_creation_input_tokens: toFiniteUsageNumber(u.cache_creation_input_tokens),
            cache_read_input_tokens: toFiniteUsageNumber(u.cache_read_input_tokens),
          };
        }
      } catch {
        // No parseable envelope from a killed child: usage stays null (never fabricated).
      }
      throw timeoutError;
    }
    if (result.error) {
      const error = new Error(`Failed to invoke claude CLI: ${result.error.message}`);
      error.code = result.error.code;
      if (["EAGAIN", "ENOMEM", "EMFILE"].includes(result.error.code)) {
        error.spawnErrno = result.error.code;
        error.code = "CLI_SPAWN_TRANSIENT";
      } else if (result.error.code === "ENOENT" && !spawnTargetMissing(bin, childEnv)) {
        // #5844: ENOENT while the binary resolves (or the cwd vanished) is not proof the CLI is absent: transient,
        // so the engine relaunches instead of ending needs-human cli.spawn_failed
        error.spawnErrno = "ENOENT";
        error.code = "CLI_SPAWN_TRANSIENT";
      } else if (DETERMINISTIC_SPAWN_ERRNOS.includes(result.error.code)) {
        // forge#4129: certain to fail again on a rerun; flagged so callers do not retry it. E2BIG (argv too large) gets
        // its own code; ENOENT and the other errnos keep theirs (forge#4021 contract).
        error.spawnErrno = result.error.code;
        error.spawnDeterministic = true;
        if (result.error.code === "E2BIG") error.code = "CLI_SPAWN_FAILED";
      }
      throw error;
    }

    const output = (stdout + stderr).trim();

    // forge#3589: turn-limit exhaustion arrives as a JSON envelope with
    // `subtype: "error_max_turns"`, possibly on a non-zero exit. Detect it from
    // the parsed stdout alone (no regex over output, #3522/#2422) on BOTH exit
    // paths, before the generic non-zero classification below, so callers can
    // tell it apart from a crash and resume the same phase.
    let maxTurnsEnvelope = null;
    try {
      const parsedEnvelope = JSON.parse(stdout.trim());
      if (parsedEnvelope && typeof parsedEnvelope === "object") maxTurnsEnvelope = parsedEnvelope;
    } catch {
      // Non-JSON stdout: not a max-turns envelope.
    }
    if (maxTurnsEnvelope?.subtype === "error_max_turns") {
      const numTurns = Number.isFinite(maxTurnsEnvelope.num_turns) ? maxTurnsEnvelope.num_turns : null;
      const err = new Error(
        `claude CLI stopped at the --max-turns limit` +
          (maxTurnsFlag ? ` (${maxTurnsFlag})` : "") +
          (numTurns !== null ? ` after ${numTurns} turns` : "") +
          `. Raise the engine max_turns setting and re-run (--retry resumes this phase).`,
      );
      err.code = "CLI_MAX_TURNS";
      err.numTurns = numTurns;
      const u = maxTurnsEnvelope.usage;
      err.usage =
        u && typeof u === "object"
          ? {
              input_tokens: toFiniteUsageNumber(u.input_tokens),
              output_tokens: toFiniteUsageNumber(u.output_tokens),
              cache_creation_input_tokens: toFiniteUsageNumber(u.cache_creation_input_tokens),
              cache_read_input_tokens: toFiniteUsageNumber(u.cache_read_input_tokens),
            }
          : null;
      throw err;
    }

    if (result.status !== 0) {
      // Non-zero exit: always emit a self-contained diagnostic, regardless of
      // whether stdout/stderr captured anything. Previously this branch threw
      // a self-referential message that unconditionally pointed to
      // previously-logged output, even when `output` was empty (the
      // success-path log call above was gated on `if (output)` and never
      // ran) -- leaving the operator with nothing to consult. See issue
      // #2258 / parent #2244.
      const hadOutput = output.length > 0;
      const signalPart = result.signal ? `, signal ${result.signal}` : "";
      // Sanitized for the diagnostic string ONLY — the actual `cliArgs` array
      // above (passed to spawnFn) is untouched. See sanitizeArgvForLog's doc
      // comment for why (#2277 — untrusted userMessage content must not reach
      // stderr/CI logs unbounded/unescaped).
      const argvSummary = sanitizeArgvForLog(cliArgs);
      const diagnostic = hadOutput
        ? `Captured output (stdout+stderr):\n${output}`
        : "No output was captured on stdout or stderr.";
      logger.log(diagnostic);

      // forge#2355: when `hadOutput` is true, embed a bounded/sanitized
      // excerpt of the actual captured output directly in the thrown
      // Error's message, rather than only pointing at the `logger.log()`
      // call above. `logger.log()` writes to the orchestrating process's
      // console/CI stream — it is NEVER persisted into the durable
      // `~/.forge/runs/*.jsonl` run-log. Only `e.message` (via
      // `bin/engine.mjs`'s `reason: e.message` / fail-fast `detail` string,
      // both of which already interpolate `e.message` verbatim) reaches that
      // persisted record. Without this, the run-log's `PHASE_FAILED.reason`
      // carried a self-referential pointer to output that was already gone
      // by the time anyone read the log — this was the single dominant
      // engine failure mode (50 of 69 `PHASE_FAILED` events in a 52-run-log
      // audit — see issue #2355). The `!hadOutput` branch below is
      // intentionally left unchanged: it was already fixed by #2258/PR #2276
      // to be self-contained.
      const outputExcerpt = hadOutput ? sanitizeOutputExcerptForLog(output) : "";
      const err = new Error(
        `claude CLI exited with status ${result.status ?? "?"}${signalPart}. ` +
          (hadOutput
            ? `Output: ${outputExcerpt}`
            : "No output was captured (stdout and stderr were both empty).") +
          ` Invocation: ${bin} ${argvSummary} (cwd: ${cwd})`,
      );
      err.code = "CLI_BACKEND_FAILED";
      err.status = result.status ?? null; err.signal = result.signal ?? null; // #4518: lets bin/lean/hostkill.mjs tell an external kill
      // forge#2241: attach the CLI's reported session-limit reset time (when
      // present) so callers (bin/engine.mjs) can surface *when* a
      // quota-exhaustion failure will clear without reading raw logs. Only
      // ever set when the pattern actually matches — never fabricated.
      // The reset text is read from stdout's parsed envelope first (stdout
      // ALONE, forge#2422), then from the combined output. Gated on the same
      // narrowed predicate as `usageLimit` (forge#3523): the engine pauses on
      // `resetAtEpochMs` alone, so a bare 429 or keyword-only failure whose
      // output happens to contain a reset clause must not carry one either.
      const isUsageLimit = detectUsageLimit(stdout, output);
      const resetAt = isUsageLimit
        ? extractSessionLimitResetTime(stdout) ?? extractSessionLimitResetTime(output)
        : undefined;
      // Structured usage-limit flag: lets the engine pause by a bounded
      // default when the reset time itself is missing or unparseable. The
      // engine, not the runner, owns that default — no epoch is fabricated here.
      if (isUsageLimit) err.usageLimit = true;
      // forge#5168: a failed login (never when the usage limit already matched,
      // which keeps precedence) lets the lane defer as `backend.auth`.
      else if (detectAuthFailure(stdout, output)) err.authFailure = true;
      // forge#5762: keep the CLI's own result text; an exit that never reached the API and is no login or limit is transient.
      Object.assign(err, cliFailureFacts(stdout));
      if (!err.usageLimit && !err.authFailure && err.cliApiMs === 0 && result.status === 1) err.cliFailed = true;
      // forge#6105: a session that did real work and then ended is_error with an API terminal reason can be resumed by id (never a relaunch)
      if (!err.usageLimit && !err.authFailure && !err.cliFailed && err.cliIsError === true && isApiTerminalReason(err.cliTerminalReason)) err.apiError = true;
      if (resetAt) {
        err.resetAt = resetAt;
        // forge#2524: also attach a machine-usable epoch-ms timestamp so
        // bin/engine.mjs can compute an actual wait duration and pause
        // in-process instead of merely displaying the reset time. Only ever
        // set when parsing succeeds — never fabricated (mirrors resetAt's
        // own contract). A future/unparseable reset time simply leaves this
        // field absent, and the caller's fail-fast/terminate behavior is
        // unaffected (see bin/engine.mjs's runIssue() pause-loop guard).
        const resetAtEpochMs = parseSessionLimitResetEpochMs(resetAt, Date.now());
        if (resetAtEpochMs !== undefined) err.resetAtEpochMs = resetAtEpochMs;
      }
      throw err;
    }

    // Parse the `--output-format json` single-result envelope requested
    // above. `claude --print --output-format json` emits a JSON object with
    // (among other fields) a top-level `result` string — the same
    // human-readable text the CLI would otherwise print in plain-text mode —
    // and a top-level `usage` object shaped like the Anthropic SDK's
    // `response.usage` (`input_tokens`/`output_tokens`/
    // `cache_creation_input_tokens`/`cache_read_input_tokens`, plus extra
    // fields we don't need). Older CLI versions that ignore
    // `--output-format` (or any other non-JSON stdout) are handled
    // defensively: any parse failure, or a parsed value missing `usage`,
    // degrades to the pre-existing `usage: null` behavior — this must never
    // throw on the success path.
    //
    // forge#2422: parse `stdout` ALONE here, not `output` (the combined
    // `stdout + stderr` string used above for the timeout/non-zero-exit
    // diagnostics). `--output-format json` writes exactly one JSON object to
    // stdout; any warning/banner text a CLI version writes to stderr on an
    // otherwise-clean, zero-exit run (deprecation notice, Node
    // `--trace-warnings`, etc.) would corrupt the combined string and break
    // `JSON.parse`, silently degrading `usage` to `null` even though valid
    // JSON was on stdout. `output` itself is untouched — the diagnostic
    // branches above still need the combined stream.
    //
    // forge#2424: each usage field is coerced with `toFiniteUsageNumber()`
    // rather than `?? 0`. `?? 0` only replaces `null`/`undefined` — a
    // non-numeric value (e.g. a string) would pass through unchanged and
    // later string-concatenate instead of numerically add in
    // bin/batch-runner.mjs's `tokenCost()` (`input + output`).
    const stdoutTrimmed = stdout.trim();
    let parsedResult = null;
    let sessionId = null;
    let usage = null;
    let turns = null;
    // forge#3696: envelope cost/duration per attempt (null when absent or non-finite).
    let costUsd = null;
    let durationMs = null;
    try {
      const parsed = JSON.parse(stdoutTrimmed);
      if (parsed && typeof parsed === "object") {
        if (Number.isFinite(parsed.num_turns)) turns = parsed.num_turns;
        if (Number.isFinite(parsed.total_cost_usd)) costUsd = parsed.total_cost_usd;
        if (Number.isFinite(parsed.duration_ms)) durationMs = parsed.duration_ms;
        parsedResult = typeof parsed.result === "string" ? parsed.result : null;
        if (typeof parsed.session_id === "string" && parsed.session_id) sessionId = parsed.session_id;
        if (parsed.usage && typeof parsed.usage === "object") {
          usage = {
            input_tokens: toFiniteUsageNumber(parsed.usage.input_tokens),
            output_tokens: toFiniteUsageNumber(parsed.usage.output_tokens),
            cache_creation_input_tokens: toFiniteUsageNumber(
              parsed.usage.cache_creation_input_tokens,
            ),
            cache_read_input_tokens: toFiniteUsageNumber(parsed.usage.cache_read_input_tokens),
          };
        }
      }
    } catch {
      // Non-JSON output (older CLI, or --output-format was ignored) —
      // parsedResult/usage stay null; fall back to raw output below.
    }

    // Prefer the parsed envelope's human-readable `.result` string so
    // console output stays prose, not a raw JSON blob; fall back to the raw
    // captured output when parsing failed or `.result` was absent.
    //
    // forge#2456: `.result` alone would otherwise silently drop any non-empty
    // `stderr` on an exit-0 run (deprecation notice, Node runtime banner,
    // etc.) — a real behavior change from the pre-#2398 baseline, where the
    // combined stdout+stderr stream was always logged. Append trimmed
    // `stderr` after the parsed result when present, so operators still see
    // it; when `stderr` is empty (the common case) the logged string is
    // unchanged. This mirrors the same "combine streams instead of dropping
    // one" fix already applied to the `run_bash` tool handler's success path
    // in #1229. `JSON.parse` itself still targets `stdout` alone (forge#2422)
    // — only the logged/displayed string composition changes here.
    //
    // forge#2483/forge#2484 (batch #2522): two follow-up fixes to the
    // forge#2456 composition above, applied together since they share the
    // exact same lines:
    //   - forge#2483: `stderrTrimmed` is untrusted subprocess output (the CLI
    //     echoes untrusted issue/PR body content — the same threat class
    //     `sanitizeArgvForLog`/`sanitizeOutputExcerptForLog` already harden
    //     for the timeout/non-zero-exit diagnostic paths above). It is now
    //     routed through the same `sanitizeOutputExcerptForLog()` helper
    //     before being concatenated into `humanOutput`, instead of reaching
    //     `logger.log()` raw.
    //   - forge#2484: `parsedResult !== null` is true even when
    //     `parsedResult === ""` (the earlier `typeof parsed.result ===
    //     "string"` check accepts `""`). Previously that produced
    //     `"" + "\n" + stderrTrimmed` — a leading-newline-only artifact.
    //     `parsedResult` (truthy check, not `!== null`) now gates the
    //     "prefix with parsedResult" behavior, so an empty `.result` falls
    //     through to the sanitized stderr alone, with no separator.
    // The `parsedResult === null` fallback branch (raw `output`) is
    // untouched by either fix — out of scope for both findings.
    const stderrTrimmed = stderr.trim();
    const sanitizedStderr = stderrTrimmed ? sanitizeOutputExcerptForLog(stderrTrimmed) : "";
    const humanOutput =
      parsedResult !== null
        ? parsedResult
          ? sanitizedStderr
            ? `${parsedResult}\n${sanitizedStderr}`
            : parsedResult
          : sanitizedStderr
        : output;
    if (humanOutput) logger.log(humanOutput);

    logger.log(
      renderSummaryCard({
        command: spec.name,
        args,
        iterations: 1,
        stopReason: "cli_exit_0",
        usage,
      }),
    );

    return {
      status: "complete",
      command: spec.name,
      iterations: 1,
      stopReason: "cli_exit_0",
      usage,
      model: "cli",
      // forge#3589: additive — the model forced via --model (null = CLI default)
      // and the envelope's turn count (null when absent), for runlog recording.
      cliModel: modelFlag,
      turns,
      costUsd,
      durationMs,
      sessionId,
      backend: "cli",
      // forge#3521: the phase's final reply (the CLI envelope's `.result`), so
      // callers can read its structured `*_RESULT` block. Additive; "" when absent.
      text: parsedResult ?? "",
    };
  } finally {
    if (tmpDir) {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }
}

/**
 * Descendant processes of `pid` (pid + command line), best effort. Used to record what was alive when a session was killed;
 * `maxCmd` caps each command line (the #4405 busy check needs it whole: a long script path would cut off the tool name).
 */
export function listDescendants(pid, { psFn = null, maxCmd = 200 } = {}) {
  try {
    const out = psFn ? psFn() : execSync("ps -eo pid=,ppid=,args=", { encoding: "utf-8", timeout: 3000, maxBuffer: 8 * 1024 * 1024 });
    const rows = String(out).split("\n").map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l)).filter(Boolean).map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), cmd: m[3].slice(0, maxCmd) }));
    const kids = []; const seen = new Set([Number(pid)]);
    for (let grew = true; grew;) { grew = false; for (const r of rows) if (!seen.has(r.pid) && seen.has(r.ppid)) { seen.add(r.pid); kids.push({ pid: r.pid, cmd: r.cmd }); grew = true; } }
    return kids.slice(0, 30);
  } catch { return []; }
}

/** #4410: cap of the tool uses one stream session records. */
const TOOL_USES_MAX = 5000;

/**
 * #4690: limit events of the systemd scope the process `pid` runs in: `tasks` (pids.events `max`: forks refused at TasksMax)
 * and `memory` (memory.events `oom_kill`). null when its cgroup or the counters are unreadable (no cgroup v2, no scope).
 */
export function readScopeLimitEvents(pid, { procRoot = "/proc", cgroupRoot = "/sys/fs/cgroup" } = {}) {
  const line = readFileSync(join(procRoot, String(pid), "cgroup"), "utf8").split("\n").find((l) => l.startsWith("0::"));
  const path = line?.slice(3).trim();
  if (!path || !path.endsWith(".scope")) return null;
  const count = (file, key) => { try { return Number((readFileSync(join(cgroupRoot, path, file), "utf8").match(new RegExp(`^${key} (\\d+)`, "m")) ?? [])[1]) || 0; } catch { return 0; } };
  return { tasks: count("pids.events", "max"), memory: count("memory.events", "oom_kill") };
}
/** #5346: tools whose unresolved tool_use means an unapplied change; the context-ceiling kill waits for their result. */
const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
/** #5346: the ceiling is a hard stop at this multiple even when an edit is still pending (loop guard). */
const CONTEXT_HARD_CAP = 1.25;
/**
 * #6924: a crashed lane process must not leave a multi-GB core file the builder then stages (GH001 at push). On POSIX the CLI
 * starts under `ulimit -c 0` (`sh -c` makes `bin` argv[0] of the exec, so quoting and PATH lookup are unchanged); win32 has no rlimit.
 */
export function withoutCoreDumps(bin, args, platform = process.platform) {
  if (platform === "win32") return { bin, args };
  return { bin: "sh", args: ["-c", 'ulimit -c 0 2>/dev/null; exec "$0" "$@"', bin, ...args] };
}

/** #7056: streamed characters (text, tool input, thinking with its signature) per output token. Measured 3.0 on real sessions; 2.5 rounds up. */
const OUTPUT_CHARS_PER_TOKEN = 2.5;
const streamedText = (c) => (c?.type === "tool_use" ? JSON.stringify(c.input ?? {}) : `${c?.text ?? ""}${c?.thinking ?? ""}${c?.signature ?? ""}`);

/**
 * Async twin of runCliBackend (core work-on live comments): the CLI runs under child_process.spawn so the caller's event
 * loop keeps turning while the session runs. It returns the SAME envelope (and throws the same errors) because the
 * argv/env building and the envelope parsing are the sync function itself: pass 1 captures the spawn arguments, the
 * child runs asynchronously, pass 2 replays the collected result through runCliBackend's `spawnFn` seam.
 *
 * Extras (#4112, #4115): `idleMs` kills a session with no stdout activity (CLI_IDLE; the last tool call and the live
 * child processes ride on the error); `maxMs` is the absolute ceiling (CLI_TIMEOUT); `stream` switches the CLI to
 * stream-json so progress is observable (the final `result` line is the envelope); `wrap(bin,args)` rewrites the spawn
 * (cgroup caps); `control` receives {pause, resume} (SIGSTOP/SIGCONT of the child's whole process group) and paused time
 * does not count as idle. `onSpawn(child)` receives the ChildProcess.
 * #4390: `contextMax` (stream only; 0 = off) kills the session once one assistant turn's context (input + cache read +
 * cache creation) reaches it, throwing CLI_CONTEXT with the stream-aggregated usage (null when none was seen) and turns.
 * #5346: the context kill defers while an Edit/Write/MultiEdit/NotebookEdit tool_use has no tool_result yet (hard stop at 1.25x contextMax).
 * #4392: `turnMax` (stream only; 0 = off) kills the session once it has produced that many assistant turns (deduped by
 * message id), throwing CLI_TURNS with `turns`, `turnMax`, `lastTool` and the stream-aggregated usage.
 * #4405: `busy(children)` (info or null) is asked once idle (at most every min(5 s, idleMs)); while it answers busy (a live
 * heavy step, test or lint child) the kill waits until idleMs + `busyMs` of silence, `onIdleExtend(info)` is told once per
 * idle stretch, and a later kill carries `extended: true` and `heavyQueue` (info.heavyQueue).
 * #4395: a stream result carries `baselineTokens`, the first assistant turn's context; absent when no message was seen.
 * #5812: and `endTokens`, the last assistant turn's context (what a `--resume` of the session starts from).
 * #4410: a stream result (and a CLI_TURNS / CLI_CONTEXT error) carries `toolUses`, [{msg, name, path, cmd}] per tool_use
 * (deduped by tool_use id, capped at TOOL_USES_MAX), for bin/lean/toolstats.mjs; absent on the non-stream path.
 * #5334: every stream kill (CLI_IDLE, CLI_TIMEOUT, a host kill's CLI_BACKEND_FAILED) carries the usage, `turns` and `toolUses`
 * seen so far, and `session` (an object the caller owns) gets `snapshot()` -> {usage, turns, toolUses} for the in-flight call.
 */
export async function runCliBackendAsync(opts) {
  const { spawnFn: _ignored, onSpawn = null, session = null, idleMs = 0, maxMs = 0, stream = false, wrap = null, control = null, contextMax = 0, turnMax = 0, busy = null, busyMs = 0, onIdleExtend = null, limitProbe = readScopeLimitEvents, ...rest } = opts;
  let captured = null;
  try {
    runCliBackend({ ...rest, spawnFn: (bin, args, o) => {
      const i = args.indexOf("--append-system-prompt-file");
      let sys = null;
      if (i >= 0) { try { sys = readFileSync(args[i + 1], "utf-8"); } catch { /* handled by the real pass */ } }
      captured = { bin, args: [...args], o, sysIdx: i, sys };
      return { status: 0, stdout: "{}", stderr: "" };
    } });
  } catch (e) { if (!captured) throw e; }
  let { bin, args } = captured;
  const { o, sysIdx, sys } = captured;
  let sysDir = null;
  if (sysIdx >= 0 && sys !== null) {
    sysDir = mkdtempSync(join(os.tmpdir(), "forgedock-cli-system-prompt-"));
    args[sysIdx + 1] = join(sysDir, "system-prompt.txt");
    writeFileSync(args[sysIdx + 1], sys, "utf-8");
  }
  if (stream) {
    const j = args.indexOf("--output-format");
    if (j >= 0) { args[j + 1] = "stream-json"; if (!args.includes("--verbose")) args.splice(j + 2, 0, "--verbose"); }
  }
  let scopeUnit = null; // #4690: set when `wrap` put the child in a limited systemd scope
  if (typeof wrap === "function") { const w = wrap(bin, args); ({ bin, args } = w); scopeUnit = w.unit ?? null; }
  let limitInfo = null;
  const ceiling = maxMs > 0 ? maxMs : o.timeout;
  let collected, idleInfo = null, ctxInfo = null, turnInfo = null;
  let streamSessionId = null;
  const msgUsage = new Map(); // #4390: assistant message id -> its usage (a message spans several stream lines)
  const toolUses = new Map(); // #4410: tool_use id -> {msg, name, path, cmd}
  const msgChars = new Map(); // #7056: assistant message id -> its streamed content blocks (block key -> characters)
  let streamModel = null; // #7056: the model that answered: a stopped session has no result line, and the lane may not have named one
  const sum = (k) => [...msgUsage.values()].reduce((a, u) => a + toFiniteUsageNumber(u[k]), 0);
  // #7056: a stream line carries the output count from the START of its message (about 10 tokens), so the content streamed sets the floor
  const outputTokens = () => [...msgUsage].reduce((a, [id, u]) => a + Math.max(toFiniteUsageNumber(u.output_tokens), Math.ceil([...(msgChars.get(id)?.values() ?? [])].reduce((x, y) => x + y, 0) / OUTPUT_CHARS_PER_TOKEN)), 0);
  const streamUsage = () => (msgUsage.size ? { input_tokens: sum("input_tokens"), output_tokens: outputTokens(), cache_creation_input_tokens: sum("cache_creation_input_tokens"), cache_read_input_tokens: sum("cache_read_input_tokens") } : null);
  if (session) session.snapshot = () => ({ usage: streamUsage(), turns: msgUsage.size, toolUses: [...toolUses.values()], streamModel }); // #5334
  try {
    collected = await new Promise((resolveP) => {
      let stdout = "", stderr = "", settled = false, timedOut = false, paused = false;
      let lineBuf = "", resultLine = null, lastTool = null;
      const pendingEdits = new Set(); let ctxArmed = null; // #5346
      const max = o.maxBuffer ?? DEFAULT_SPAWN_MAX_BUFFER_BYTES;
      const startedAt = Date.now();
      let lastActivity = startedAt, pausedAt = 0, pausedTotal = 0, timer = null, busyAsk = null, extendedSince = null, extendInfo = null;
      const finish = (r) => { if (settled) return; settled = true; clearInterval(timer); resolveP(r); };
      let child;
      const input = typeof o.input === "string" ? o.input : null; // forge#4129: large prompt over stdin
      try { const sp = withoutCoreDumps(bin, args); child = spawn(sp.bin, sp.args, { cwd: o.cwd, env: o.env, stdio: [input === null ? "ignore" : "pipe", "pipe", "pipe"], detached: true, windowsHide: true }); }
      catch (error) { return finish({ status: null, signal: null, pid: 0, error, stdout: "", stderr: "" }); }
      if (input !== null) { child.stdin.on("error", () => { /* child exited before reading: surfaced by close */ }); child.stdin.end(input); }
      const signalGroup = (sig) => { try { process.kill(-child.pid, sig); } catch { try { child.kill(sig); } catch { /* gone */ } } };
      const ctl = {
        pause() { if (paused || settled) return false; paused = true; pausedAt = Date.now(); signalGroup("SIGSTOP"); return true; },
        resume() { if (!paused) return false; paused = false; const d = Date.now() - pausedAt; pausedTotal += d; lastActivity = Date.now(); signalGroup("SIGCONT"); return true; },
        get paused() { return paused; },
      };
      if (control && typeof control === "object") Object.assign(control, { pause: ctl.pause, resume: ctl.resume, isPaused: () => paused });
      onSpawn?.(child);
      const kill = () => { if (paused) ctl.resume(); signalGroup("SIGTERM"); setTimeout(() => signalGroup("SIGKILL"), 5000).unref?.(); };
      const tick = Math.max(20, Math.min(1000, (idleMs || 4000) / 4));
      timer = setInterval(() => {
        const now = Date.now();
        if (!paused && idleMs > 0 && now - lastActivity >= idleMs && !idleInfo && !ctxInfo && !turnInfo) {
          let info = null, settle = false;
          if (typeof busy === "function" && busyMs > 0 && now - lastActivity < idleMs + busyMs) {
            const prev = busyAsk && busyAsk.since === lastActivity ? busyAsk : null;
            if (prev && now - prev.at < Math.min(5000, idleMs)) info = prev.info;
            else {
              try { info = busy(listDescendants(child.pid, { maxCmd: 8192 })) || null; } catch { info = null; }
              busyAsk = { at: now, since: lastActivity, info };
              // The synchronous `ps` blocked the loop: output the child wrote meanwhile is read before a first "not busy" kills.
              settle = !info && !(prev && prev.info === null);
            }
          }
          if (settle) { /* re-decided next tick */ } else if (info) {
            extendInfo = info;
            if (extendedSince !== lastActivity) { extendedSince = lastActivity; try { onIdleExtend?.(info); } catch { /* observer only */ } }
          } else {
            const extended = extendedSince === lastActivity;
            idleInfo = { lastTool, children: listDescendants(child.pid), idleMs, pid: child.pid, extended, heavyQueue: extended ? extendInfo?.heavyQueue ?? null : null };
            kill();
          }
        }
        // #4405: a separate check, so the absolute ceiling still applies while the idle kill is extended (busy) or settling.
        // #4690: the scope's pids/memory events say the lane hit its own limit (the scope cgroup is gone once the child exits, so sample live)
        if (scopeUnit && !limitInfo && !timedOut && !idleInfo && !ctxInfo && !turnInfo) {
          let ev = null; try { ev = limitProbe(child.pid); } catch { ev = null; }
          if (ev && (ev.tasks > 0 || ev.memory > 0)) { limitInfo = { limit: ev.tasks > 0 ? "tasks" : "memory", unit: scopeUnit, events: ev }; kill(); }
        }
        if (!timedOut && !idleInfo && !ctxInfo && !turnInfo && !limitInfo && now - startedAt - pausedTotal - (paused ? now - pausedAt : 0) >= ceiling) { timedOut = true; kill(); }
      }, tick);
      timer.unref?.();
      const noteLine = (line) => {
        if (!line.startsWith("{") || line.length > 4_000_000) return;
        let j; try { j = JSON.parse(line); } catch { return; }
        if (typeof j?.session_id === "string" && j.session_id) streamSessionId = j.session_id; // #5829: a context stop names the session so it can be compacted
        if (j?.type === "result") resultLine = line;
        else if (j?.type === "user" && Array.isArray(j.message?.content)) {
          // #5346: a tool_result closes its edit; a ceiling crossed mid-edit stops the session at this safe point
          for (const c of j.message.content) if (c?.type === "tool_result" && c.tool_use_id) pendingEdits.delete(c.tool_use_id);
          if (ctxArmed && !pendingEdits.size && !ctxInfo && !turnInfo && !idleInfo && !timedOut) { ctxInfo = { context: ctxArmed.context, lastTool: ctxArmed.lastTool }; kill(); }
        } else if (j?.type === "assistant" && Array.isArray(j.message?.content)) {
          for (const c of j.message.content) {
            if (c?.type !== "tool_use") continue;
            lastTool = { name: c.name, input: JSON.stringify(c.input ?? {}).slice(0, 200), at: Date.now() };
            if (EDIT_TOOLS.has(c.name) && c.id) pendingEdits.add(c.id); // #5346: an unapplied edit is not a checkpointable point
            const key = c.id ?? `${j.message.id}#${toolUses.size}`, inp = c.input ?? {};
            if (!toolUses.has(key) && toolUses.size < TOOL_USES_MAX) toolUses.set(key, { msg: j.message.id ?? null, name: c.name ?? null,
              path: typeof (inp.file_path ?? inp.path) === "string" ? (inp.file_path ?? inp.path) : null, cmd: typeof inp.command === "string" ? inp.command.slice(0, 1000) : null });
          }
          const u = j.message.usage;
          if (u && typeof u === "object") {
            const mid = j.message.id ?? `#${msgUsage.size}`;
            msgUsage.set(mid, u);
            if (!j.parent_tool_use_id && typeof j.message.model === "string" && j.message.model.startsWith("claude-")) streamModel = j.message.model;
            const chars = msgChars.get(mid) ?? new Map(); msgChars.set(mid, chars);
            for (const c of j.message.content) { const t = streamedText(c); chars.set(c?.id ?? `${c?.type}:${t.length}:${t.slice(0, 64)}`, t.length); } // keyed: a repeated line counts once
            const ctx = toFiniteUsageNumber(u.input_tokens) + toFiniteUsageNumber(u.cache_read_input_tokens) + toFiniteUsageNumber(u.cache_creation_input_tokens);
            if (contextMax > 0 && ctx >= contextMax && !ctxInfo && !turnInfo && !idleInfo && !timedOut) {
              // #5346: never restart mid-edit: wait for the pending edit's tool_result, unless the hard cap (1.25x) is reached
              if (pendingEdits.size && ctx < contextMax * CONTEXT_HARD_CAP) ctxArmed ??= { context: ctx, lastTool };
              else { ctxInfo = { context: ctx, lastTool }; kill(); }
            }
            else if (turnMax > 0 && msgUsage.size >= turnMax && !ctxInfo && !turnInfo && !idleInfo && !timedOut) { turnInfo = { lastTool }; kill(); }
          }
        }
      };
      child.stdout.on("data", (d) => {
        lastActivity = Date.now();
        if (stream) {
          lineBuf += d.toString("utf-8");
          let nl;
          while ((nl = lineBuf.indexOf("\n")) >= 0) { noteLine(lineBuf.slice(0, nl).trim()); lineBuf = lineBuf.slice(nl + 1); }
          if (lineBuf.length > 4_000_000) lineBuf = "";
        } else if (stdout.length < max) stdout += d.toString("utf-8");
      });
      child.stderr.on("data", (d) => { lastActivity = Date.now(); if (stderr.length < max) stderr += d.toString("utf-8"); });
      child.on("error", (error) => finish({ status: null, signal: null, pid: child.pid ?? 0, error, stdout, stderr }));
      child.on("close", (status, signal) => {
        if (stream && lineBuf.trim()) noteLine(lineBuf.trim());
        finish({ status: timedOut ? null : status, signal, pid: child.pid ?? 0, stdout: stream ? (resultLine ?? "") : stdout, stderr,
          ...(timedOut ? { error: Object.assign(new Error("spawnSync ETIMEDOUT"), { code: "ETIMEDOUT" }) } : {}) });
      });
    });
  } finally { if (sysDir) rmSync(sysDir, { recursive: true, force: true }); }
  if (limitInfo) {
    const err = new Error(`claude CLI lane hit its scope ${limitInfo.limit} limit (${limitInfo.unit}) and was stopped`);
    err.code = "CLI_LANE_LIMIT"; err.limit = limitInfo.limit; err.unit = limitInfo.unit; err.events = limitInfo.events; err.usage = streamUsage(); err.turns = msgUsage.size; err.streamModel = streamModel; err.toolUses = [...toolUses.values()];
    throw err;
  }
  if (turnInfo) {
    const err = new Error(`claude CLI session reached its turn budget (${turnMax} turns) and was stopped`);
    err.code = "CLI_TURNS"; err.turns = msgUsage.size; err.turnMax = turnMax; err.lastTool = turnInfo.lastTool; err.sessionId = streamSessionId; err.streamModel = streamModel; err.usage = streamUsage(); err.toolUses = [...toolUses.values()];
    throw err;
  }
  if (ctxInfo) {
    const err = new Error(`claude CLI session reached ${ctxInfo.context} context tokens (ceiling ${contextMax}) after ${msgUsage.size} turn(s) and was stopped`);
    err.code = "CLI_CONTEXT"; err.sessionId = streamSessionId; err.context = ctxInfo.context; err.contextMax = contextMax; err.turns = msgUsage.size; err.lastTool = ctxInfo.lastTool; err.streamModel = streamModel;
    err.usage = streamUsage(); err.toolUses = [...toolUses.values()];
    throw err;
  }
  if (idleInfo) {
    const mins = Math.round((idleInfo.idleMs / 60000) * 10) / 10;
    const err = new Error(`claude CLI had no stream activity for ${mins} min and was killed (idle${idleInfo.extended ? ", after the busy extension" : ""}). Last tool: ${idleInfo.lastTool ? `${idleInfo.lastTool.name} ${idleInfo.lastTool.input}` : "none"}. Live children: ${idleInfo.children.map((c) => `${c.pid}:${c.cmd}`).join("; ") || "none"}`);
    err.code = "CLI_IDLE"; err.lastTool = idleInfo.lastTool; err.children = idleInfo.children; err.idleMs = idleInfo.idleMs;
    err.extended = idleInfo.extended; err.heavyQueue = idleInfo.heavyQueue;
    err.usage = streamUsage(); err.turns = msgUsage.size; err.streamModel = streamModel; err.toolUses = [...toolUses.values()]; // #5334
    throw err;
  }
  let r;
  try { r = runCliBackend({ ...rest, spawnFn: () => collected }); } catch (err) {
    // #5334: a killed stream (CLI_TIMEOUT, host kill) never reached its result line: keep what the stream showed
    if (stream && msgUsage.size && err && typeof err === "object") { err.usage ??= streamUsage(); err.turns ??= msgUsage.size; err.streamModel ??= streamModel; err.toolUses ??= [...toolUses.values()]; }
    throw err;
  }
  // #4395: the session baseline is the first assistant turn's context (system prompt, tools, instructions, first prompt).
  const first = msgUsage.values().next().value;
  if (stream && toolUses.size && r && typeof r === "object") r.toolUses = [...toolUses.values()];
  if (first && r && typeof r === "object") r.baselineTokens = toFiniteUsageNumber(first.input_tokens) + toFiniteUsageNumber(first.cache_read_input_tokens) + toFiniteUsageNumber(first.cache_creation_input_tokens);
  // #5812: the last assistant turn's context: what a resume of this session starts from
  const last = [...msgUsage.values()].pop();
  if (last && r && typeof r === "object") r.endTokens = toFiniteUsageNumber(last.input_tokens) + toFiniteUsageNumber(last.cache_read_input_tokens) + toFiniteUsageNumber(last.cache_creation_input_tokens);
  return r;
}

// ---------------------------------------------------------------------------
// Command spec resolution
// ---------------------------------------------------------------------------

/**
 * Resolve a command name to its spec file under commandsDir.
 *
 * Supports flat (`work-on`) and nested (`work-on/build`,
 * `work-on/build/architect`) command names. A leading slash and a trailing
 * `.md` are tolerated. Returns null if the spec does not exist or the name is
 * empty / contains a path-traversal segment.
 *
 * @param {string} commandsDir - Absolute path to the commands/ directory.
 * @param {string} commandName - e.g. "work-on", "/review-pr", "work-on/build".
 * @returns {string|null} Absolute path to the spec file, or null.
 */
export function resolveSpecPath(commandsDir, commandName) {
  if (typeof commandName !== "string" || commandName.trim() === "") return null;
  const clean = commandName
    .trim()
    .replace(/^[\\/]+/, "")
    .replace(/\.md$/i, "");
  // Split on BOTH separators — on Windows a backslash in the name would
  // otherwise survive as a single segment and be re-normalized by path.join,
  // bypassing the traversal check below.
  const segments = clean.split(/[\\/]/).filter(Boolean);
  if (segments.length === 0) return null;
  // Reject path traversal — command names must stay within commands/.
  if (segments.some((s) => s === ".." || s === ".")) return null;
  const candidate = join(commandsDir, ...segments) + ".md";
  // Defense-in-depth: the resolved path must remain inside commandsDir even
  // if a segment slipped through (belt-and-suspenders with the check above).
  const rel = relative(commandsDir, candidate);
  if (rel.startsWith("..") || isAbsolute(rel)) return null;
  return existsSync(candidate) ? candidate : null;
}

/**
 * List all available command names (relative to commandsDir, without .md),
 * recursing into nested directories. Names always use `/` separators
 * regardless of platform.
 *
 * @param {string} commandsDir
 * @returns {string[]} Sorted command names.
 */
export function listCommands(commandsDir) {
  const out = [];
  function walk(dir) {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.name.endsWith(".md")) {
        const rel = relative(commandsDir, full)
          .split(/[\\/]/)
          .join("/")
          .replace(/\.md$/, "");
        out.push(rel);
      }
    }
  }
  walk(commandsDir);
  return out.sort();
}

/**
 * Load a command spec. Throws a descriptive error (code UNKNOWN_COMMAND) listing
 * available commands if the name does not resolve.
 *
 * @param {string} commandsDir
 * @param {string} commandName
 * @returns {{path: string, name: string, content: string}}
 */
export function loadCommandSpec(commandsDir, commandName) {
  const path = resolveSpecPath(commandsDir, commandName);
  if (!path) {
    const available = listCommands(commandsDir);
    const err = new Error(
      `Unknown command: "${commandName}"\n\nAvailable commands:\n  ${available.join("\n  ")}`,
    );
    err.code = "UNKNOWN_COMMAND";
    err.available = available;
    throw err;
  }
  const name = String(commandName).trim().replace(/^\/+/, "").replace(/\.md$/i, "");
  return { path, name, content: readFileSync(path, "utf-8") };
}

// ---------------------------------------------------------------------------
// Prompt assembly
// ---------------------------------------------------------------------------

/**
 * Assemble the system prompt from a loaded spec.
 *
 * @param {{name: string, content: string}} spec
 * @param {{repoRoot?: string}} [opts]
 * @returns {string}
 */
export function buildSystemPrompt(spec, opts = {}) {
  const { repoRoot } = opts;
  return [
    `You are ForgeDock's standalone command runner. You are executing the "/${spec.name}" command directly via the Anthropic API — NOT inside Claude Code.`,
    ``,
    `Follow the command specification below exactly. You have three tools to do real work:`,
    `  - read_file: read a file from disk`,
    `  - write_file: create or overwrite a file`,
    `  - run_bash: run a shell command (git, gh, scripts/, build/test commands, etc.)`,
    ``,
    `Use run_bash for all git/gh operations and for running scripts from scripts/. Post FORGE annotations to GitHub via the gh CLI exactly as the spec instructs. Do not ask the user questions — this is a headless run. When the command is fully complete, stop and emit a concise final summary of what was accomplished.`,
    repoRoot ? `\nWorking directory / repo root: ${repoRoot}` : "",
    ``,
    `=== COMMAND SPECIFICATION (commands/${spec.name}.md) ===`,
    spec.content,
  ]
    .filter((line) => line !== false && line !== undefined && line !== null)
    .join("\n");
}

/**
 * Assemble the system prompt to forward to the CLI backend (issue #2019).
 *
 * This is deliberately NOT `buildSystemPrompt()` reused verbatim:
 * `buildSystemPrompt()` was written for the API backend's custom, minimal
 * 3-tool loop (`read_file`/`write_file`/`run_bash`) and explicitly tells the
 * model "You have three tools to do real work" — that claim is false for the
 * CLI backend, which runs inside the full `claude` CLI with its own native
 * tool set (Read/Write/Edit/Bash/etc.) and its own default system prompt.
 * Passing the API-flavored prompt to the CLI via `--append-system-prompt-file`
 * would misinform the model about which tools it actually has.
 *
 * Forwarded via `--append-system-prompt-file` (see `runCliBackend`), which
 * *appends* to the CLI's own default system prompt rather than replacing it
 * — the CLI keeps its normal tool descriptions/environment info, with the
 * ForgeDock command specification layered on top, mirroring how invoking
 * `/${spec.name}` as a real Claude Code slash command would behave.
 *
 * @param {{name: string, content: string}} spec
 * @returns {string}
 */
export function buildCliSystemPrompt(spec) {
  return [
    `You are executing the ForgeDock "/${spec.name}" command. Follow the command specification below exactly, using your normal available tools to do the work (file edits, git, gh, running scripts/build/test commands, etc.). Post FORGE annotations to GitHub via the gh CLI exactly as the spec instructs. Do not ask the user questions — this is a headless run. When the command is fully complete, stop and emit a concise final summary of what was accomplished.`,
    ``,
    `=== COMMAND SPECIFICATION (commands/${spec.name}.md) ===`,
    spec.content,
  ].join("\n");
}

/**
 * Build the initial user message equivalent to the Claude Code slash invocation.
 *
 * @param {string} commandName
 * @param {string[]|string} args
 * @returns {string}
 */
export function buildUserMessage(commandName, args) {
  const name = String(commandName).trim().replace(/^\/+/, "");
  const argStr = Array.isArray(args) ? args.join(" ") : String(args ?? "");
  return `Execute: /${name} ${argStr}`.trim();
}

// ---------------------------------------------------------------------------
// Tool registry
// ---------------------------------------------------------------------------

/** Anthropic tool-use schemas for the runtime's tool loop. */
export const TOOL_DEFINITIONS = [
  {
    name: "read_file",
    description:
      "Read the contents of a file. Path must be relative to the working directory. Absolute paths and paths that escape the working directory (e.g. '../') are rejected.",
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path to read (relative to working directory)." },
      },
      required: ["path"],
    },
  },
  {
    name: "write_file",
    description:
      "Create or overwrite a file with the given content. Parent directories are created as needed. Path must be relative to the working directory. Absolute paths and paths that escape the working directory (e.g. '../') are rejected.",
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path to write (relative to working directory)." },
        content: { type: "string", description: "Full file content." },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "run_bash",
    description:
      "Run a shell command in the working directory and return combined stdout/stderr. Use for git, gh, scripts/, build, and test commands.",
    input_schema: {
      type: "object",
      properties: {
        command: { type: "string", description: "Shell command to execute." },
      },
      required: ["command"],
    },
  },
];

/**
 * Resolve a tool-supplied path against cwd unless it is already absolute.
 * @param {string} cwd
 * @param {string} p
 */
function resolvePath(cwd, p) {
  return isAbsolute(p) ? p : join(cwd, p);
}

/**
 * Resolve a model-controlled path, confining it to cwd.
 *
 * Absolute paths are rejected outright — the runner is designed to feed
 * untrusted third-party content into the model loop (prompt injection is
 * explicitly in scope), so model-controlled paths must never escape the working
 * directory. A prompt-injection payload could otherwise call
 * read_file("/proc/self/environ") to leak ANTHROPIC_API_KEY into model context,
 * or write_file("/etc/cron.d/evil") for privilege escalation.
 *
 * Mirrors the guard used by resolveSpecPath (the positive example already in
 * this file): reject when relative(cwd, resolved) starts with ".." or is
 * absolute.
 *
 * The lexical checks above only inspect the path *string* — they do not
 * protect against a symlink pre-existing inside cwd (planted by an earlier
 * tool call, or already present on disk) that lexically resolves inside cwd
 * but dereferences at the OS level to a location outside it. To close that
 * gap, the resolved path's *real* (symlink-free) location is also checked
 * against the *real* cwd before returning. write_file targets frequently
 * don't exist yet (its mkdirSync call runs after this function returns), so
 * realpathSync would throw ENOENT if run on the leaf directly — this walks
 * up to the nearest existing ancestor, resolves *that*, and rejoins the
 * non-existent remainder. Unlike bin/registry.mjs's normalizeDir() (a
 * non-security path-normalization helper), there is no fail-open fallback
 * here: this is a security confinement check, so a resolution failure must
 * never be treated as "no symlink present".
 *
 * @param {string} cwd   - Absolute path to the allowed root directory.
 * @param {string} p     - Model-supplied path (must be relative).
 * @returns {string}     - Absolute resolved path (guaranteed inside cwd).
 * @throws {Error}       - If p is absolute or resolves outside cwd (lexically
 *                         or after symlink resolution).
 */
function resolveConfinedPath(cwd, p) {
  if (isAbsolute(p)) {
    throw new Error(
      `Absolute paths are not permitted. Use a path relative to the working directory. Got: ${p}`,
    );
  }
  const resolved = join(cwd, p);
  const rel = relative(cwd, resolved);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(
      `Path escape detected: "${p}" resolves outside the working directory. Use a path relative to the working directory.`,
    );
  }

  // Symlink-resolution check: walk up from `resolved` to the nearest
  // existing ancestor (this may be `cwd` itself, if none of the
  // intermediate directories exist yet — the common case for write_file),
  // realpath that ancestor, then rejoin the not-yet-existing remainder.
  const realCwd = realpathSync.native(cwd);
  let existingAncestor = resolved;
  const remainder = [];
  while (!existsSync(existingAncestor)) {
    const parent = dirname(existingAncestor);
    if (parent === existingAncestor) break; // reached filesystem root — give up walking
    remainder.unshift(basename(existingAncestor));
    existingAncestor = parent;
  }
  const realAncestor = realpathSync.native(existingAncestor);
  const realResolved =
    remainder.length > 0 ? join(realAncestor, ...remainder) : realAncestor;

  const realRel = relative(realCwd, realResolved);
  if (realRel.startsWith("..") || isAbsolute(realRel)) {
    throw new Error(
      `Path escape detected: "${p}" resolves outside the working directory. Use a path relative to the working directory.`,
    );
  }

  // Residual TOCTOU assumption: we return the lexical `resolved` path rather
  // than `realResolved` so that callers (readFileSync / writeFileSync) work
  // correctly with not-yet-existing paths (where realResolved === resolved
  // anyway, since there is nothing to dereference).  The check above verified
  // confinement on the realpath of the nearest *existing* ancestor, but a
  // concurrent actor that mutates the filesystem between this check and the
  // caller's open() call could in theory introduce a symlink that evades the
  // guard — a classic time-of-check / time-of-use (TOCTOU) window.
  //
  // This is acceptable under the current threat model because:
  //   1. Tool calls are executed in a strictly sequential, synchronous
  //      `for...of` loop (see the runLive tool-use loop).  There is no async
  //      gap and no concurrent tool execution within the runner itself.
  //   2. A prompt-injected model therefore cannot create this race — it would
  //      need to schedule two tool calls simultaneously, which the loop
  //      prevents.
  //   3. Only an independent, external OS process running concurrently could
  //      exploit the window, which is outside the stated single-shot
  //      prompt-injection threat model.
  //
  // If the runner is ever refactored to execute tool calls concurrently or
  // asynchronously, this assumption MUST be revisited.  Mitigations to
  // consider at that point include: operating on `realResolved` directly
  // (eliminating the lexical/realpath split), or opening the file with an
  // O_NOFOLLOW-equivalent flag so the kernel rejects a symlink at open time.
  return resolved;
}

// ---------------------------------------------------------------------------
// Windows bash shim detection
// ---------------------------------------------------------------------------

/**
 * Path fragments that identify Windows bash shims — executables that exist on
 * disk but are launchers or redirectors rather than real bash installations.
 * On systems without WSL these shims either fail or open the Windows Store UI.
 *
 * Used by resolveBashShell() to skip shim paths returned by `where bash.exe`,
 * so that a real bash installation (e.g. Git for Windows) is preferred over a
 * shim that happens to appear earlier on PATH.
 *
 * Fragments are matched case-insensitively against the normalised (backslash)
 * form of each candidate path.
 */
const WINDOWS_BASH_SHIM_FRAGMENTS = [
  "\\WindowsApps\\", // Windows Store app shim tree (opens Store if WSL absent)
  "\\System32\\bash.exe", // WSL inbox launcher (fails without WSL)
];

/**
 * Return true when a Windows path points to a known bash shim rather than a
 * real bash installation. Shims pass existsSync() but will fail or open the
 * Windows Store UI when WSL is not installed.
 *
 * Matching is case-insensitive and tolerates forward-slash separators so the
 * helper works correctly regardless of how the path was produced.
 *
 * @param {string} p - Candidate path to test.
 * @returns {boolean}
 */
export function isWindowsBashShim(p) {
  if (typeof p !== "string") return false;
  const normalised = p.replace(/\//g, "\\").toLowerCase();
  return WINDOWS_BASH_SHIM_FRAGMENTS.some((frag) =>
    normalised.includes(frag.toLowerCase()),
  );
}

// Guard so the "no bash found" warning fires at most once per process, even
// when run_bash is invoked many times in a single runner session.
let _bashWarningEmitted = false;

/**
 * Resolve an explicit bash shell for run_bash, or undefined to fall back to the
 * platform default shell. The system prompt instructs the model to use
 * bash-style git/gh/scripts invocations, so executing under bash keeps behavior
 * consistent across platforms rather than following the host default (cmd.exe
 * on Windows). A FORGEDOCK_SHELL override always wins. When no bash is found we
 * return undefined so execSync falls back to the platform default and non-bash
 * hosts still work.
 *
 * On Windows, discovery order is:
 *   1. FORGEDOCK_SHELL env var (override — wins unconditionally)
 *   2. PATH lookup via `where bash.exe` (catches Scoop, winget, custom prefixes)
 *      Known shim paths (WindowsApps, System32\bash.exe) are filtered out so
 *      that a real bash installation is preferred over a stub that may fail or
 *      open the Windows Store UI if WSL is not installed.
 *   3. Hardcoded candidates: standard Git for Windows (x64 + x86) + Scoop + WSL
 *   4. undefined → platform default shell (cmd.exe); emits a one-time stderr warning
 *
 * @returns {string|undefined} Absolute path to a bash shell, or undefined.
 */
export function resolveBashShell() {
  // Explicit override always wins (even cmd.exe, if the operator insists).
  const override = process.env.FORGEDOCK_SHELL;
  if (override && override.trim()) return override.trim();

  if (process.platform === "win32") {
    // 1. PATH-based discovery — covers Scoop, winget, and custom install
    //    prefixes that place bash.exe on PATH but not under Program Files.
    //    `where.exe` is a standalone tool in System32; run it via the default
    //    shell so restricted environments that lack `where` degrade gracefully.
    //    All results are filtered to skip known shim paths before the first
    //    real bash candidate is accepted (see isWindowsBashShim).
    try {
      const fromPath = execSync("where bash.exe", {
        encoding: "utf-8",
        stdio: ["pipe", "pipe", "pipe"],
        timeout: 3000,
        shell: true,
      })
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.length > 0 && !isWindowsBashShim(l))
        .find((l) => existsSync(l));
      if (fromPath) return fromPath;
    } catch {
      // `where` failed or returned no results — fall through to hardcoded list.
    }

    // 2. Hardcoded candidates: standard Git for Windows (machine-wide x64 + x86),
    //    Scoop convention (%USERPROFILE%\scoop\apps\git\current\bin\bash.exe),
    //    and WSL bash (%SystemRoot%\System32\bash.exe).
    //    Note: System32\bash.exe is the WSL inbox launcher — it works when WSL is
    //    installed but is a shim that fails without WSL.  It is listed last so
    //    real Git-for-Windows paths take priority.
    const candidates = [
      join(process.env.ProgramFiles || "C:\\Program Files", "Git", "bin", "bash.exe"),
      join(
        process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)",
        "Git",
        "bin",
        "bash.exe",
      ),
      // Scoop installs Git under %USERPROFILE%\scoop\apps\git\current\.
      join(
        process.env.USERPROFILE || "",
        "scoop",
        "apps",
        "git",
        "current",
        "bin",
        "bash.exe",
      ),
      join(process.env.SystemRoot || "C:\\Windows", "System32", "bash.exe"),
    ];
    const found = candidates.find((c) => c && existsSync(c));
    if (found) return found;

    // 3. No bash found anywhere — warn the operator once so the silent cmd.exe
    //    fallback does not go unnoticed. Writing to stderr keeps stdout clean
    //    for callers that pipe or parse runner output.
    if (!_bashWarningEmitted) {
      _bashWarningEmitted = true;
      process.stderr.write(
        "[ForgeDock] Warning: bash not found on this system. run_bash commands " +
          "will execute under cmd.exe, which may not support bash idioms " +
          "(heredocs, scripts/*.sh, single-quote semantics). Install Git for " +
          "Windows (https://gitforwindows.org) or Scoop (`scoop install git`), " +
          "or set FORGEDOCK_SHELL to the absolute path of bash.exe to suppress " +
          "this warning.\n",
      );
    }
    return undefined;
  }
  // POSIX: prefer bash, fall back to /bin/sh (bash-compatible enough).
  return ["/bin/bash", "/usr/bin/bash", "/bin/sh"].find((c) => existsSync(c));
}

/**
 * Build the concrete tool handlers bound to a working directory.
 *
 * Each handler returns a string (the tool_result content). Handlers may throw;
 * the loop catches and reports the error back to the model as an error result.
 *
 * @param {string} cwd
 * @param {string|null} [runIssueNumber] - issue number scoping the per-run TMPDIR (forge#3572)
 * @param {string|null} [leaseHolder] - engine lease id stamped as FORGE_LEASE_HOLDER in the child env
 * @returns {Record<string, (input: object) => string>}
 */
export function getToolHandlers(cwd, runIssueNumber = null, leaseHolder = null) {
  return {
    read_file: ({ path }) => {
      if (!path) throw new Error("read_file requires a 'path'");
      return readFileSync(resolveConfinedPath(cwd, path), "utf-8");
    },
    write_file: ({ path, content }) => {
      if (!path) throw new Error("write_file requires a 'path'");
      const target = resolveConfinedPath(cwd, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content ?? "", "utf-8");
      return `Wrote ${Buffer.byteLength(content ?? "", "utf-8")} bytes to ${path}`;
    },
    run_bash: ({ command }) => {
      if (!command) throw new Error("run_bash requires a 'command'");
      // Scrub the Anthropic API key from the child environment. The runner is
      // designed to feed untrusted third-party content (issue/PR bodies via gh)
      // into the model loop, so a prompt-injection payload could otherwise issue
      // a run_bash command that exfiltrates the key. gh/git auth tokens
      // (GH_TOKEN/GITHUB_TOKEN) are intentionally left intact.
      const childEnv = withLeaseHolder(withRunTmpdir(withForgedockHome({ ...process.env }), { issue: runIssueNumber, cwd }), leaseHolder);
      delete childEnv.ANTHROPIC_API_KEY;
      // Run under bash when available so bash-style commands the model emits
      // (heredocs, scripts/*.sh, single-quote semantics) behave consistently
      // across platforms. `undefined` lets spawnSync fall back to the platform
      // default shell (see `shell: shell || true` below).
      const shell = resolveBashShell();
      // Resolve wall-clock timeout. FORGEDOCK_BASH_TIMEOUT overrides the
      // module default so operators can tune per-repo or per-CI-job without
      // touching source. NaN / non-positive values fall back to the default.
      const rawTimeout = parseInt(process.env.FORGEDOCK_BASH_TIMEOUT, 10);
      const timeoutMs =
        Number.isFinite(rawTimeout) && rawTimeout > 0
          ? rawTimeout
          : DEFAULT_BASH_TIMEOUT_MS;
      const startMs = Date.now();
      // Use spawnSync (not execSync) so stderr is captured on BOTH the success
      // and failure paths. execSync only ever *returns* stdout on success —
      // stderr is only exposed via the thrown error's `.stderr` on a nonzero
      // exit — even though the tool schema above promises combined
      // stdout/stderr and the failure path below already concatenates both.
      // That meant diagnostics a command writes to stderr while still exiting
      // 0 (git/npm/linter warnings) silently vanished from what the agent
      // loop sees. spawnSync returns { stdout, stderr, status, signal, error }
      // uniformly regardless of exit status, so both streams are always
      // available. `shell: shell || true` preserves execSync's implicit
      // "always run via a shell" behavior for compound commands (&&, pipes,
      // heredocs) when resolveBashShell() returns undefined.
      // maxBuffer defaults to 50 MB. FORGEDOCK_MAX_BUFFER_BYTES overrides it so
      // tests can trigger ENOBUFS with a small value without generating 50 MB of
      // output.  Non-positive or non-finite values fall back to the default.
      const rawMaxBuffer = parseInt(process.env.FORGEDOCK_MAX_BUFFER_BYTES, 10);
      const maxBuffer =
        Number.isFinite(rawMaxBuffer) && rawMaxBuffer > 0
          ? rawMaxBuffer
          : DEFAULT_SPAWN_MAX_BUFFER_BYTES;
      const result = spawnSync(command, {
        cwd,
        encoding: "utf-8",
        maxBuffer,
        timeout: timeoutMs,
        env: childEnv,
        shell: shell || true,
      });
      const stdout = result.stdout ? String(result.stdout) : "";
      const stderr = result.stderr ? String(result.stderr) : "";
      // Check ENOBUFS BEFORE the timedOut fallback. When a command both exceeds
      // maxBuffer AND runs past timeoutMs, both result.error.code === "ENOBUFS"
      // and elapsedMs >= timeoutMs are simultaneously true. The elapsedMs
      // fallback (check 2 below) is a heuristic catch-all that must not
      // override a specific, authoritative error code. ENOBUFS is always the
      // correct diagnosis when present — surface it first. (issue #1364)
      if (result.error?.code === "ENOBUFS") {
        // The process ran but produced more output than maxBuffer allows.
        // spawnSync populates result.stdout/stderr up to the limit before
        // setting result.error — surface what was captured so the agent has
        // actionable context rather than a misleading "failed to start" error.
        const partial = (stdout + stderr).trim();
        const bufDisplay =
          maxBuffer < 1024
            ? `${maxBuffer} bytes`
            : maxBuffer < 1024 * 1024
              ? `${Math.round(maxBuffer / 1024)}KB`
              : `${Math.round(maxBuffer / (1024 * 1024))}MB`;
        throw new Error(
          `Command output exceeded ${bufDisplay} buffer limit (output truncated).` +
            (partial ? `\nPartial output:\n${partial}` : ""),
        );
      }
      // Detect timeout. Two reliable indicators:
      //   1. result.error.code === "ETIMEDOUT" — Node sets this on the error
      //      object specifically when spawnSync's own `timeout` option fires
      //      and it kills the child. This is the authoritative Node-initiated
      //      kill signal.
      //   2. elapsedMs >= timeoutMs — elapsed-wall-time fallback for platforms
      //      (primarily Windows) where the ETIMEDOUT error code is unreliable.
      //      If we spent at least as long as the timeout, the timer must have
      //      fired, since a voluntarily-exiting process would have returned
      //      before then.
      //
      // NOTE: `result.signal === "SIGTERM"` is intentionally NOT included.
      // spawnSync sets result.signal for ANY signal that terminated the child —
      // including SIGTERM from external sources (supervisors, orchestrators,
      // `timeout(1)` wrappers, or the child self-signaling) that are entirely
      // unrelated to this runner's timeout. Including it caused any externally-
      // sent SIGTERM to be misreported as a ForgeDock timeout (issue #1240).
      //
      // Gate all of this on `result.status === null` so a legitimately-
      // completed process near the timeout boundary is never misreported.
      // ENOBUFS is excluded above — it is checked first so a command that both
      // overflows the buffer AND exceeds the timeout gets the correct message.
      const elapsedMs = Date.now() - startMs;
      const timedOut =
        result.status === null &&
        (result.error?.code === "ETIMEDOUT" || elapsedMs >= timeoutMs);
      if (timedOut) {
        const timeoutSecs = Math.round(timeoutMs / 1000);
        const partial = (stdout + stderr).trim();
        throw new Error(
          `Command timed out after ${timeoutSecs}s and was killed. ` +
            `Set FORGEDOCK_BASH_TIMEOUT (ms) to adjust.` +
            (partial ? `\nPartial output:\n${partial}` : ""),
        );
      }
      if (result.error) {
        // spawnSync-level failure to even launch the process (e.g. ENOENT
        // for a missing shell binary) — distinct from a nonzero exit status
        // below.
        throw new Error(`Command failed to start: ${result.error.message}`);
      }
      if (result.status !== 0) {
        // Surface the command's output AND exit status to the model so it
        // can react to failures rather than silently swallowing them.
        throw new Error(
          `Command failed (exit ${result.status ?? "?"}):\n${stdout}${stderr}`.trim(),
        );
      }
      // Combined stdout/stderr on success — matches the tool schema's
      // documented contract.
      return stdout + stderr;
    },
  };
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/**
 * Render the dry-run preview: what would be sent to the API, no network.
 *
 * `systemPrompt` in `ctx` must already be the backend-appropriate prompt —
 * callers resolve `backend === "cli" ? cliSystemPrompt : systemPrompt` before
 * calling this (see `runCommand`). This function branches the `tools:` line
 * (and the on-disk-vs-inline framing of the system-prompt line) on `backend`
 * so the preview accurately reflects what each backend actually sends: the
 * `api` backend sends `TOOL_DEFINITIONS` (its custom read_file/write_file/
 * run_bash loop) inline as `system`; the `cli` backend uses the `claude`
 * CLI's own native tool set and receives the prompt via
 * `--append-system-prompt-file`, not inline (issue #2019).
 *
 * @param {{spec: object, systemPrompt: string, userMessage: string, model: string, maxIterations: number, backend?: "cli"|"api"}} ctx
 * @returns {string}
 */
export function renderDryRun(ctx) {
  const { spec, systemPrompt, userMessage, model, maxIterations, backend } = ctx;
  const backendLine =
    backend === "cli"
      ? `│ backend:        cli (claude CLI detected — no ANTHROPIC_API_KEY needed)`
      : backend === "api"
        ? `│ backend:        api (ANTHROPIC_API_KEY required)`
        : null;
  const toolsLine =
    backend === "cli"
      ? `│ tools:          claude CLI's native tools (Read/Write/Edit/Bash/etc. — not TOOL_DEFINITIONS below)`
      : `│ tools:          ${TOOL_DEFINITIONS.map((t) => t.name).join(", ")}`;
  const systemPromptLine =
    backend === "cli"
      ? `│ system prompt:  ${systemPrompt.length} chars (appended to CLI's default via --append-system-prompt-file)`
      : `│ system prompt:  ${systemPrompt.length} chars`;
  return [
    `┌─ ForgeDock run (dry-run) ───────────────────────────────`,
    `│ command:        /${spec.name}`,
    `│ spec:           ${spec.path}`,
    backendLine,
    `│ model:          ${model}`,
    `│ max iterations: ${maxIterations}`,
    toolsLine,
    systemPromptLine,
    `│ user message:   ${userMessage}`,
    `└─────────────────────────────────────────────────────────`,
    ``,
    `(dry-run) No API call made. Set ANTHROPIC_API_KEY and install`,
    `@anthropic-ai/sdk, then drop --dry-run to execute the pipeline.`,
  ]
    .filter((line) => line !== null && line !== undefined)
    .join("\n");
}

/**
 * Render the pipeline summary card emitted on completion.
 * @param {{command: string, args: string[], iterations: number, stopReason: string, usage?: object|null}} ctx
 * @returns {string}
 */
export function renderSummaryCard(ctx) {
  const { command, args, iterations, stopReason, usage = null } = ctx;
  const argStr = Array.isArray(args) ? args.join(" ") : String(args ?? "");
  const lines = [
    ``,
    `┌─ ForgeDock pipeline summary ────────────────────────────`,
    `│ command:    /${command} ${argStr}`.trimEnd(),
    `│ iterations: ${iterations}`,
    `│ stop:       ${stopReason}`,
  ];
  if (usage) {
    lines.push(
      `│ tokens:     ${usage.input_tokens} in / ${usage.output_tokens} out`,
      `│ cache:      ${usage.cache_read_input_tokens} read / ${usage.cache_creation_input_tokens} write`,
    );
  } else {
    lines.push(`│ tokens:     N/A`);
  }
  lines.push(
    `└─────────────────────────────────────────────────────────`,
  );
  if (usage) {
    lines.push(
      `FORGE:USAGE_JSON:${JSON.stringify(usage)}`,
    );
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Orchestrator
// ---------------------------------------------------------------------------

/**
 * Run a ForgeDock command outside Claude Code.
 *
 * @param {object} opts
 * @param {string} opts.commandsDir          - Absolute path to commands/.
 * @param {string} opts.commandName          - Command to run (e.g. "work-on").
 * @param {string[]} [opts.args]             - Command arguments.
 * @param {string} [opts.cwd]                - Working directory (default cwd).
 * @param {string} [opts.apiKey]             - Anthropic API key (default env).
 * @param {string} [opts.model]              - Model id. Resolution order when
 *   omitted: $FORGEDOCK_MODEL env > forge.yaml `agents.default_model` (in
 *   `cwd`) > hardcoded DEFAULT_MODEL.
 * @param {number} [opts.maxIterations]      - Tool-loop bound.
 * @param {boolean} [opts.dryRun]            - Preview without an API call.
 * @param {string} [opts.backend]            - "cli" | "api" | "auto" (default
 *   "auto"). Resolution order when omitted: $FORGEDOCK_BACKEND env > "auto".
 *   "auto" prefers the local Claude Code CLI when detected (no
 *   ANTHROPIC_API_KEY needed); without a CLI it uses the API backend only
 *   with the owner's opt-in (`isApiBackendApproved()`, #4257), else it fails
 *   with a typed CLI_BACKEND_UNAVAILABLE — api is never the default. This
 *   precedence is intentional/shipped (issue #2003's accepted acceptance
 *   criteria) and is NOT changed by issue #2020 — that issue only adds a
 *   discoverability notice (below) for the case where the ladder silently
 *   preferred `cli` while an `ANTHROPIC_API_KEY` was also available, so
 *   users know the `--backend api`/`FORGEDOCK_BACKEND=api` override exists.
 * @param {{log: Function, error?: Function}} [opts.logger] - Output sink.
 * @returns {Promise<{status: string, command: string, [k: string]: any}>}
 */
export async function runCommand(opts = {}) {
  const {
    commandsDir,
    commandName,
    args = [],
    cwd = process.cwd(),
    apiKey = process.env.ANTHROPIC_API_KEY,
    model = process.env.FORGEDOCK_MODEL ||
      resolveConfiguredDefaultModel(cwd) ||
      DEFAULT_MODEL,
    maxIterations = DEFAULT_MAX_ITERATIONS,
    dryRun = false,
    backend = process.env.FORGEDOCK_BACKEND || "auto",
    runtimeEnv = process.env,
    logger = console,
    leaseHolder = null,
  } = opts;

  assertOpenCodeNativeRuntime({
    env: runtimeEnv,
    operation: "Claude-backed ForgeDock runner",
  });

  const spec = loadCommandSpec(commandsDir, commandName);
  const systemPrompt = buildSystemPrompt(spec, { repoRoot: cwd });
  // CLI-backend-specific prompt (issue #2019) — see buildCliSystemPrompt's
  // doc comment for why this must NOT be the same string as `systemPrompt`
  // above (that one is written for the API backend's custom 3-tool loop).
  const cliSystemPrompt = buildCliSystemPrompt(spec);
  const userMessage = buildUserMessage(commandName, args);

  // Resolve the backend before dry-run so the preview reports what would
  // actually run. isClaudeCliAvailable() is bounded by CLI_PROBE_TIMEOUT_MS
  // and never throws on detection failure, so this cannot make --dry-run (or
  // the start of a live run) hang or fail even when `claude` is absent or
  // misbehaving. An explicitly invalid `backend` value DOES throw here —
  // surfacing a bad --backend/FORGEDOCK_BACKEND value immediately, before any
  // work is attempted, rather than silently ignoring it.
  let resolvedBackend = resolveBackend({ requested: backend, cwd, env: runtimeEnv });

  if (resolvedBackend === "cli" && backend === "auto") {
    const readiness = checkExecutionBackend({ requested: "auto", cwd, apiKey, env: runtimeEnv });
    // #4257: readiness only reports api when the owner approved it.
    if (readiness.backend === "api") resolvedBackend = "api";
  }

  if (dryRun) {
    logger.log(
      renderDryRun({
        spec,
        systemPrompt: resolvedBackend === "cli" ? cliSystemPrompt : systemPrompt,
        userMessage,
        model,
        maxIterations,
        backend: resolvedBackend,
      }),
    );
    return {
      status: "dry-run",
      command: spec.name,
      args,
      specPath: spec.path,
      model,
      backend: resolvedBackend,
    };
  }

  if (resolvedBackend === "cli") {
    // Discoverability notice (issue #2020): the "auto" ladder's CLI-first
    // precedence is intentional, shipped behavior (issue #2003's accepted
    // acceptance criteria: "prefers CLI when present, falls back to SDK")
    // and is NOT changed here — reverting it would contradict that accepted
    // design, exactly as sibling issue #2023 found for the analogous
    // init-enrich ladder. The actual gap #2020 identified is that this
    // choice is invisible on a live run: --dry-run reports the resolved
    // backend via renderDryRun() above, but a live run previously printed
    // nothing, so a user who has both `claude` on PATH and
    // ANTHROPIC_API_KEY set has no signal that the ladder picked "cli" over
    // their key, nor that `--backend api`/`FORGEDOCK_BACKEND=api` exists to
    // pin the previous (API-only) behavior. Gate strictly on:
    //   - `backend` being the raw, pre-resolution "auto"/default value (an
    //     explicit `--backend cli`/`FORGEDOCK_BACKEND=cli` request needs no
    //     "did you mean to override" hint — the user already chose).
    //   - `apiKey` being truthy (silent for the common CLI-only case with no
    //     key at all — nothing to "switch away from").
    if (backend === "auto" && apiKey) {
      logger.log(
        "Using the claude CLI backend (found on PATH). ANTHROPIC_API_KEY is also set — " +
          "pass --backend api or set FORGEDOCK_BACKEND=api to use the API backend instead.",
      );
    }

    // maxIterations only applies to the api backend — a single `claude --print`
    // invocation has no iteration-cap concept (it is NOT `--max-turns`; see the
    // per-command settings below). `model` is forwarded as `--model` (forge#3589).
    // Warn (rather than silently drop) when the caller explicitly supplied
    // maxIterations, so the behavior is discoverable outside of --dry-run.
    // hasOwnProperty on the raw opts (not the destructured, default-applied
    // values above) is required here: model/maxIterations always resolve to
    // a computed default, so checking their truthiness would fire this
    // warning on every single cli-backend run.
    const ignoredOptions = [];
    if (Object.prototype.hasOwnProperty.call(opts, "maxIterations"))
      ignoredOptions.push("maxIterations");
    if (ignoredOptions.length > 0) {
      logger.log(
        `Warning: --${ignoredOptions.join(" and --")} ${
          ignoredOptions.length > 1 ? "are" : "is"
        } ignored on the cli backend (a single claude --print has no iteration cap). ` +
          `Use --backend api to honor ${
            ignoredOptions.length > 1 ? "these options" : "this option"
          }.`,
      );
    }
    // Pass the exact absolute path isClaudeCliAvailable() already validated
    // for this cwd (issue #2741) — resolveClaudeCliBinary() reuses that same
    // per-cwd cache, so this does not trigger a second probe. Falls back to
    // the bare "claude" name only if resolution genuinely found nothing
    // (e.g. an injected-execImpl test scenario with no path-like output),
    // preserving prior behavior in that edge case.
    const resolvedBin = resolveClaudeCliBinary(cwd);
    // forge#3589: per-command CLI settings. Precedence: forge.yaml
    // engine.<stem>_model (most specific), then the run-level model the caller
    // explicitly supplied (opts.model, e.g. the engine's --model), else omit (the CLI's own default; no behaviour change).
    // max_turns comes from config only. Flags are forwarded only when the
    // installed CLI version supports them.
    const commandSettings = resolveCommandEngineSettings(cwd, commandName);
    const runLevelModel = Object.prototype.hasOwnProperty.call(opts, "model")
      ? sanitizeCliModel(resolveModelAlias(opts.model))
      : null;
    let cliModel = commandSettings.model ?? runLevelModel;
    let cliMaxTurns = commandSettings.maxTurns;
    // forge#4065: minimal phase session flags, computed per call (never cached).
    let sessionFlags = [];
    if (resolvedBin) {
      const caps = getClaudeCliCapabilities(cwd);
      if (cliModel && !caps.model) cliModel = null;
      if (cliMaxTurns && !caps.maxTurns) cliMaxTurns = null;
      sessionFlags = buildMinimalSessionFlags(commandName, caps);
    }
    if (!resolvedBin && backend === "auto") {
      // #4257: never cross to the paid API backend without the owner's opt-in.
      if (!isApiBackendApproved({ cwd, env: runtimeEnv })) throw cliUnavailableError();
      resolvedBackend = "api";
    } else if (!resolvedBin) {
      const err = new Error("The configured claude CLI path disappeared before invocation.");
      err.code = "CLI_BACKEND_UNAVAILABLE";
      throw err;
    } else {
      return runCliWithStalePathRecovery({
        backend,
        cwd,
        bin: resolvedBin,
        cliOptions: {
          spec,
          userMessage,
          systemPrompt: cliSystemPrompt,
          args,
          cwd,
          logger,
          model: cliModel,
          maxTurns: cliMaxTurns,
          leaseHolder,
          sessionFlags,
        },
      });
    }
  }

  if (!apiKey) {
    const err = new Error(
      "ANTHROPIC_API_KEY is not set. Export your Anthropic API key to run the live pipeline, " +
        "pass --dry-run to preview, or use --backend cli (requires the `claude` CLI on PATH, " +
        "already authenticated) to run without an API key.",
    );
    err.code = "NO_API_KEY";
    throw err;
  }

  // Lazy/optional SDK import — keeps the package dependency-free until a live
  // run is actually requested.
  let Anthropic;
  try {
    ({ default: Anthropic } = await import("@anthropic-ai/sdk"));
  } catch {
    const err = new Error(
      "@anthropic-ai/sdk is not installed. Install it with:\n  npm install @anthropic-ai/sdk\nThen re-run, or use --dry-run to preview without the SDK.",
    );
    err.code = "NO_SDK";
    throw err;
  }

  const client = new Anthropic({ apiKey });
  // NOTE on /proc/$PPID/environ (Linux): deleting from process.env calls
  // unsetenv() at the C level, which does NOT update the kernel's
  // /proc/<pid>/environ snapshot (that is fixed at execve() time). A
  // run_bash payload can still read /proc/$PPID/environ and recover the
  // key if it was set in the shell environment before the node process
  // started. The only effective JavaScript-layer mitigation is the
  // child-env scrub in run_bash: `childEnv = {...process.env}; delete
  // childEnv.ANTHROPIC_API_KEY` — this prevents the child from inheriting
  // the key in its own process.env, which is sufficient for
  // `process.env.ANTHROPIC_API_KEY` access. The /proc/$PPID/environ vector
  // is a known Linux limitation at the OS level; closing it would require
  // a native module (e.g. prctl PR_SET_DUMPABLE) or process isolation.
  // See: issue #1370 for tracking this known limitation.
  const handlers = getToolHandlers(cwd, issueFromArgs(args), leaseHolder);
  const messages = [{ role: "user", content: userMessage }];

  // Accumulate token usage across all messages.create() calls in this run.
  // Field names match the Anthropic SDK's response.usage object exactly.
  const usage = {
    input_tokens: 0,
    output_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
  };

  let iterations = 0;
  while (iterations < maxIterations) {
    iterations++;

    const response = await client.messages.create({
      model,
      max_tokens: DEFAULT_MAX_TOKENS,
      system: systemPrompt,
      tools: TOOL_DEFINITIONS,
      messages,
    });

    // Accumulate usage — guard each field for null/undefined (SDK omits
    // cache fields when prompt caching is not active).
    const ru = response.usage ?? {};
    usage.input_tokens += ru.input_tokens ?? 0;
    usage.output_tokens += ru.output_tokens ?? 0;
    usage.cache_creation_input_tokens += ru.cache_creation_input_tokens ?? 0;
    usage.cache_read_input_tokens += ru.cache_read_input_tokens ?? 0;

    messages.push({ role: "assistant", content: response.content });

    for (const block of response.content) {
      if (block.type === "text" && block.text.trim()) {
        logger.log(block.text);
      }
    }

    if (response.stop_reason !== "tool_use") {
      // `max_tokens` is a TRUNCATED assistant turn, not a clean finish — report
      // it distinctly so callers (and CI) don't treat a cut-off run as success.
      const status =
        response.stop_reason === "max_tokens" ? "incomplete" : "complete";
      logger.log(
        renderSummaryCard({
          command: spec.name,
          args,
          iterations,
          stopReason: response.stop_reason,
          usage,
        }),
      );
      return {
        status,
        command: spec.name,
        iterations,
        stopReason: response.stop_reason,
        usage,
        model,
        backend: "api",
        // forge#3521: final assistant text (see the CLI backend's `text`).
        text: (response.content || [])
          .filter((blk) => blk.type === "text" && typeof blk.text === "string")
          .map((blk) => blk.text)
          .join("\n"),
      };
    }

    const toolResults = [];
    for (const block of response.content) {
      if (block.type !== "tool_use") continue;
      const handler = handlers[block.name];
      let content;
      let isError = false;
      try {
        if (!handler) throw new Error(`Unknown tool: ${block.name}`);
        content = String(handler(block.input ?? {}) ?? "");
      } catch (e) {
        content = `Error: ${e.message}`;
        isError = true;
      }
      toolResults.push({
        type: "tool_result",
        tool_use_id: block.id,
        content: truncateToolResult(content),
        is_error: isError,
      });
    }
    messages.push({ role: "user", content: toolResults });
  }

  logger.log(
    renderSummaryCard({
      command: spec.name,
      args,
      iterations,
      stopReason: "max_iterations",
      usage,
    }),
  );
  return {
    status: "max-iterations",
    command: spec.name,
    iterations,
    usage,
    model,
    backend: "api",
  };
}

/**
 * #5334: USD per million tokens by model family [input, output, cache read, cache write], for sessions killed before the
 * CLI's `result` line (the only place it reports a cost). An estimate: callers flag it `cost_estimated`. #7056: it counts toward a
 * hard cap, so each row is at or above the list price of every 5.x model of the family, with the 1 h cache-write rate.
 */
const TOKEN_PRICES = { opus: [5, 25, 0.5, 10], opusOld: [15, 75, 1.5, 30], fable: [10, 50, 1, 20], sonnet: [3, 15, 0.3, 4], haiku: [1, 5, 0.1, 2] };
export function estimateCostUsd(usage, model = null) {
  if (!usage || typeof usage !== "object") return null;
  let fam = /opus|haiku|sonnet|fable/i.exec(String(model ?? ""))?.[0]?.toLowerCase() ?? "sonnet"; // unnamed/"default" model: the middle tier
  if (/3-opus|opus-4(?!-[5-9])/i.test(String(model))) fam = "opusOld"; // up to Opus 4.1
  const [i, o, cr, cw] = TOKEN_PRICES[fam];
  const t = (k) => toFiniteUsageNumber(usage[k]);
  return Math.round(((t("input_tokens") * i + t("output_tokens") * o + t("cache_read_input_tokens") * cr + t("cache_creation_input_tokens") * cw) / 1e6) * 1e6) / 1e6;
}
