#!/usr/bin/env node
import { createRequire } from "module";
import { existsSync } from "fs";
import { spawnSync } from "child_process";
import { releaseOnPrCreate } from "../lean/hold.mjs";
import { dirname, join, resolve as resolvePath } from "path";
import { fileURLToPath, pathToFileURL } from "url";
const _require = createRequire(import.meta.url);

/** Absolute path to the ForgeDock installation root (parent of bin/). */
const FORGE_HOME = resolvePath(dirname(fileURLToPath(import.meta.url)), "..", "..");

// Lazy-loaded invariants module and YAML declarations (loaded once on first use).
// Using a lazy import avoids top-level await and keeps the module synchronous
// for the simple path — invariant loading only happens when a branch checkout
// command is detected.
// Sentinel states for _invariants:
//   null   — import not yet attempted
//   false  — a prior import attempt failed (do NOT retry; stay fail-open)
//   object — successfully loaded module namespace (cached)
let _invariants = null;
let _invariantDecls = null;

async function getInvariants() {
  // A prior import attempt already failed — stay fail-open, do not retry.
  if (_invariants === false) return { module: null, decls: [] };
  // Successful load cached from a previous call.
  if (_invariants !== null) return { module: _invariants, decls: _invariantDecls };
  // Not yet attempted — try importing now.
  try {
    _invariants = await import(
      pathToFileURL(join(FORGE_HOME, "bin", "engine", "invariants.mjs")).href
    );
    _invariantDecls = _invariants.loadInvariants(
      join(FORGE_HOME, "forge-invariants.yaml")
    );
  } catch {
    // invariants.mjs unavailable (fresh install, partial update) — fail-open.
    // Mark the failure with a distinct sentinel so we don't re-attempt the
    // import on every subsequent call.
    _invariants = false;
    _invariantDecls = [];
    return { module: null, decls: [] };
  }
  return { module: _invariants, decls: _invariantDecls };
}

/**
 * bin/hooks/pre-tool-use.mjs — ForgeDock PreToolUse hook.
 *
 * Deterministic enforcement layer (issues #1250, #1323): intercepts tool
 * calls before they execute and hard-blocks pipeline violations.
 *
 * === Hook protocol ===
 *
 * Claude Code sends a JSON payload to stdin and reads the exit code:
 *   exit 0  — allow the tool call
 *   exit 2  — block the tool call (error message on stderr is shown to agent)
 *
 * Input payload (stdin JSON):
 *   {
 *     "hook_event_name": "PreToolUse",
 *     "session_id": "...",
 *     "tool_name": "Bash",
 *     "tool_input": { "command": "gh pr create ..." }
 *   }
 *
 * === Enforced rules ===
 *
 * 1. PR branch target validation
 *    Intercepts `gh pr create` and validates `--base` against the
 *    pipeline's allowed targets (staging, milestone/<slug>).
 *    Hard-blocks PRs targeting main.
 *
 * 2. Label transition validation
 *    Intercepts `gh issue edit --add-label` and validates the transition
 *    against the workflow label state machine.
 *    Blocks invalid transitions (e.g. jumping from investigating to merged).
 *
 * 3. Declared precondition checks (from forge-invariants.yaml)
 *    Intercepts git checkout / git worktree add / git switch commands and
 *    evaluates pretooluse-scope invariants declared in forge-invariants.yaml.
 *    Currently: branch_must_exist_on_remote — blocks checkouts of branches
 *    that don't exist on origin (catches hallucinated branch names before
 *    they cause a mid-build git failure).
 *
 * 4. Gist visibility guard (issue #1729)
 *    Intercepts `gh gist create --public` and hard-blocks it.
 *    Memory-bearing pipeline gists (FORGE:KNOWLEDGE_GIST, FORGE:MILESTONE_INDEX,
 *    FORGE:PRIOR_GIST, FORGE:MEMORY_INDEX) MUST be secret — publishing them to
 *    a world-readable Gist exposes root causes, file paths, and security findings.
 *    Override: set FORGE_ALLOW_PUBLIC_GIST=1 in the shell environment before
 *    starting Claude Code (operator-set only — agents cannot bypass this by
 *    setting env vars via Bash tool calls, as this hook reads process.env which
 *    is set at process start, not at tool-call time).
 *
 * 5. Filesystem-root `find` guard (issue #2034)
 *    Intercepts any Bash command containing a `find` invocation whose search
 *    root is `/` or a bare Git-Bash drive mount (`/c`, `/d`, ...) and
 *    hard-blocks it. On Windows Git Bash, `/` spans every mounted drive, so a
 *    root-anchored `find` never terminates and accumulates as an orphaned,
 *    CPU-exhausting process once its parent sub-agent exits (issue #1984 was
 *    a narrow, single-call-site precursor fix — this rule is the systemic,
 *    deterministic follow-up). No override — a root-anchored `find` has no
 *    legitimate use in any ForgeDock pipeline.
 *
 * 6. Attribution guard
 *    Intercepts commit / PR / issue / comment creation commands (`git commit`,
 *    `gh pr create|edit|comment`, `gh issue create|edit|comment`) and
 *    hard-blocks any whose message or body carries the Claude Code harness
 *    default attribution — "🤖 Generated with [Claude Code]", "Co-Authored-By:
 *    Claude", or the `noreply@anthropic.com` co-author trailer. Pipeline output
 *    is ForgeDock-branded; the assistant-tool attribution must never leak into
 *    a repo's public commit/PR/issue history. The agent is told to remove the
 *    attribution and, where a footer is wanted, use the ForgeDock signature.
 *    Override: set FORGE_ALLOW_AI_ATTRIBUTION=1 in the shell environment before
 *    starting Claude Code (operator-set only — same process.env semantics as
 *    the gist guard above).
 *
 * 9. Main-checkout mutation guard (issue #3650) — enforced by default
 *    Enforced (exit 2) unless FORGE_ENFORCE_MAIN_CHECKOUT_GIT=0, which downgrades it
 *    to a stderr warning (#3873). Ref-only verbs are narrowed: `git branch -d/-D/-m/-f`
 *    is denied only for the branch checked out in the target dir, and
 *    `git restore --staged` (index only) is allowed.
 *    It denies `git checkout|switch|stash|merge`, `git reset --hard`, and
 *    `gh pr checkout` when the shell's cwd is the main (non-worktree) checkout
 *    (`git rev-parse --git-dir` equals `--git-common-dir`). Pipeline workers and
 *    reviewers share that tree with the operator; mutating it races with them.
 *    Read-only git, `git checkout -b`, `git worktree ...`, and anything in a
 *    linked worktree stay allowed. Fails open when the repo cannot be resolved,
 *    and treats `git -C <dir>`, `--git-dir`, `--work-tree` and a leading `cd` as
 *    indeterminate (allowed). Override: FORGE_ALLOW_MAIN_CHECKOUT_GIT=1 in the
 *    shell environment (operator-set only).
 *
 * Rules 1-4 and 6 only apply inside a ForgeDock-managed directory (a directory
 * with a `forge.yaml` or `.forgedock` marker) — see `isForgeDockManagedCwd()`
 * (issue #1591). The hook installs into the user's global
 * `~/.claude/settings.json`, so without this guard every Bash call in every
 * repo on the machine would be subject to these ForgeDock-specific rules,
 * including unrelated repos where `main` is a legitimate PR target.
 *
 * Rule 5 is deliberately NOT gated by `isForgeDockManagedCwd()` — it runs
 * before that check. A filesystem-root `find` is a universal footgun with no
 * legitimate use anywhere (unlike Rules 1-4/6, which are ForgeDock-pipeline-
 * specific), and gating it the same way would leave it silently disabled
 * inside git worktrees, which typically carry no `forge.yaml`/`.forgedock`
 * marker of their own — exactly where build/review sub-agents run.
 *
 * === Fail-open contract ===
 *
 * Any uncaught error or parse failure exits 0 (allow) — this hook must
 * NEVER prevent a legitimate tool call due to a hook bug.
 *
 * === Wiring ===
 *
 * Installed into ~/.claude/settings.json under hooks.PreToolUse by
 * `forgedock install` (via bin/settings-hook.mjs). The install entry carries
 * `matcher: "Bash"` so Claude Code's harness only spawns this script for
 * Bash tool calls, not every tool call.
 * Removed by `forgedock uninstall`.
 */

// ---------------------------------------------------------------------------
// Label state machine
// Valid successors for each workflow label. Only forward transitions allowed.
// ---------------------------------------------------------------------------

/**
 * Allowed label transitions: from → [to, ...]
 * A label not in this map can be added freely (not a workflow: label).
 *
 * `workflow:invalid` is reachable from `ready-to-build`, `building`, and
 * `in-review` (issue #2326) — not just from `investigating` — because
 * invalidity is not always discovered where the pipeline first labels the
 * issue "ready to build". A cheap false positive is usually caught during
 * investigation; a subtler one is only disproved once the architect/build
 * phase reads the actual code and tests (see #2312: the premise wasn't
 * disproved until Phase 3C.6 read `bin/tests/engine-crash.test.mjs`).
 *
 * These three post-investigation successors are NOT unconditional, though —
 * see EVIDENCE_REQUIRED_TARGETS below and its enforcement in
 * checkLabelTransition(). Reaching `workflow:invalid` from any of these
 * three states requires a posted reversal comment (a second
 * `FORGE:INVESTIGATOR` comment carrying `**Verdict**: INVALID`) already on
 * the issue — the state machine still refuses a bare relabel with no
 * evidence trail. This preserves the original protection (see history below)
 * while making the terminal state reachable where it is actually discovered.
 *
 * History: this map was introduced by #1250/#1513 to stop arbitrary/skipped
 * label jumps (e.g. investigating → merged in one hop) — it enforces that
 * every workflow label transition follows the pipeline's real phase order,
 * with corrective error messages naming the legal next states. Widening a
 * terminal-reachability edge is safe as long as an equivalent guard (the
 * evidence precondition) replaces the blanket "not reachable at all" rule
 * for the specific case this hook was never asked to consider: legitimate,
 * evidenced invalidation discovered after ready-to-build.
 */
const LABEL_TRANSITIONS = {
  "workflow:investigating": ["workflow:ready-to-build", "workflow:invalid", "workflow:decomposed"],
  "workflow:ready-to-build": ["workflow:building", "workflow:invalid"],
  "workflow:building": ["workflow:in-review", "workflow:ready-to-build", "workflow:invalid"], // retry allowed; evidenced reversal allowed (#2326)
  "workflow:in-review": ["workflow:merged", "workflow:building", "workflow:invalid", "workflow:remediating", "workflow:awaiting-merge"], // review → re-build allowed; evidenced reversal allowed (#2326); remediation handoff (#3541) and merge-queue handoff (#1810)
  "workflow:remediating": ["workflow:in-review", "workflow:awaiting-merge", "workflow:merged", "workflow:invalid"], // #3541/#3565: remediation → re-review/merge; evidenced reversal allowed
  "workflow:awaiting-merge": ["workflow:merged", "workflow:in-review", "workflow:remediating", "workflow:invalid"], // #1810/#3565: merge queue; evidenced reversal allowed
  "workflow:merged": [],     // terminal — no successors
  "workflow:merged-unverified": [], // terminal — a human decides (#5443)
  "workflow:invalid": [],    // terminal
  "workflow:decomposed": [], // terminal
};

// Every state in scripts/transition-label.sh VALID_STATES must be a key above
// (a missing key makes the guard fail open for that state — #3541/#3565).
// A drift test in bin/tests/pre-tool-use.test.mjs enforces this.

/**
 * States from which a transition to `workflow:invalid` requires posted
 * evidence (a reversal comment), rather than being freely allowed.
 * `workflow:investigating` is deliberately excluded — invalidation
 * discovered during initial investigation is the pipeline's normal,
 * unguarded path (Phase 1D) and needs no additional precondition.
 */
const EVIDENCE_REQUIRED_FOR_INVALID_FROM = new Set([
  "workflow:ready-to-build",
  "workflow:building",
  "workflow:in-review",
  "workflow:remediating",
  "workflow:awaiting-merge",
]);

/**
 * `authorAssociation` values (as returned by `gh issue view --json comments`,
 * which GitHub computes server-side from the commenter's actual repo/org
 * relationship) that are trusted to post reversal evidence. Deliberately
 * NOT a hardcoded bot login: the pipeline's own `gh` identity legitimately
 * rotates (issue #1722 — the primary automation account's token went invalid
 * mid-batch and a session switched to a maintainer's personal account to keep
 * working), and a literal-login allowlist would fail closed the next time
 * identity rotates. Checking the GitHub-computed relationship instead of a
 * specific account name survives that rotation: whichever account is
 * authenticated, as long as it is an org member / repo owner / granted
 * collaborator access, reports one of these three values regardless of which
 * account it is. Everything else — `CONTRIBUTOR`, `FIRST_TIME_CONTRIBUTOR`,
 * `NONE`, or a missing/malformed field — is untrusted and must NOT satisfy
 * the evidence check (issue #2332: this repo is public with no interaction
 * restrictions, so any free GitHub account can otherwise post a comment
 * matching the marker + verdict text below).
 */
const TRUSTED_REVERSAL_AUTHOR_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

/**
 * A reversal comment is a `FORGE:INVESTIGATOR` annotation whose verdict is
 * INVALID — i.e. a second investigation report that supersedes the
 * original CONFIRMED/PARTIAL verdict with citable evidence (see #2312's
 * "Investigation Report — CORRECTED" comment for the live example this
 * pattern is modeled on). Matching on the marker + verdict line only (not
 * on incident-specific text like issue numbers or the word "CORRECTED")
 * keeps this a general-purpose evidence check, not a one-off special case.
 *
 * In addition to the marker + verdict text, the comment's author must carry
 * a trusted `authorAssociation` (see TRUSTED_REVERSAL_AUTHOR_ASSOCIATIONS
 * above, issue #2332) — otherwise any commenter, with no write access to the
 * repository, could forge the marker text and unlock this transition.
 *
 * @param {Array<{body?: string, authorAssociation?: string}>} comments
 * @returns {boolean}
 */
function hasInvalidReversalEvidence(comments) {
  if (!Array.isArray(comments)) return false;
  return comments.some((c) => {
    const body = String((c && c.body) || "");
    if (!body.includes("FORGE:INVESTIGATOR")) return false;
    if (!/\*\*Verdict\*\*:\s*INVALID/i.test(body)) return false;
    const association = String((c && c.authorAssociation) || "").toUpperCase();
    return TRUSTED_REVERSAL_AUTHOR_ASSOCIATIONS.has(association);
  });
}

/** Labels that are never allowed as a PR --base target. */
const FORBIDDEN_PR_BASES = ["main", "master"];

/** Labels that are always valid (non-workflow labels are not constrained). */
const WORKFLOW_LABEL_PREFIX = "workflow:";

// ---------------------------------------------------------------------------
// Rule 5 constants (issue #2034)
// Declared here — above the top-level `await main()` call — for the same
// reason the label-transition/PR-base constants above are: a top-level
// `await` suspends module evaluation at that statement, so any top-level
// `const` declared textually AFTER it (unlike hoisted `function` declarations)
// is still in its temporal dead zone when `main()` first runs, and would
// throw a ReferenceError the instant `checkFindRoot()` reads it — silently
// swallowed by main()'s fail-open catch, defeating the whole rule.
// ---------------------------------------------------------------------------

/**
 * Match a `find` search-root token that reaches the exact same whole-drive,
 * non-terminating scan on Git Bash as the bare filesystem root (`/`) or a
 * bare drive mount (`/c`, `/d`, ...). This includes trailing-slash drive
 * mounts (`/c/`) — a natural way to write the same root, since `/c` and
 * `/c/` are the identical directory — and the dot/double-slash root
 * variants `/.`, `/..`, `//`, which likewise resolve to (or immediately
 * above, which Git Bash still normalizes to) the same whole-drive tree
 * (issue #2113 — PR #2112 review finding SEC-1: `find /c/` was silently
 * ALLOWED because the prior regex had no trailing-slash/dot alternative).
 * This also includes the trailing-slash dot forms `/./` and `/../` — the
 * dot alternative did not originally carry the same optional trailing
 * slash the drive-letter alternative got in #2113, so those two bare
 * tokens reached the identical whole-drive scan but were wrongly ALLOWED
 * (issue #2213).
 *
 * Deliberately does NOT match `/c/Users/...`, `/./foo`, `/../foo` (with
 * anything beyond the trailing slash), or any other scoped absolute path —
 * only the bare root/drive-mount token itself, optionally followed by
 * exactly one trailing slash (drive-letter and dot/double-slash cases) or
 * standing alone. Case-insensitive on the drive letter only (POSIX paths
 * are otherwise case-sensitive).
 */
const FIND_ROOT_TOKEN_RE = /^\/(?:[a-zA-Z]\/?|\.{1,2}\/?|\/)?$/;

/**
 * Shell metacharacters that can glue a command name to an adjacent token
 * without whitespace (e.g. `cd /tmp;find /`, `$(find /...)`, `` `find /` ``,
 * `echo x&&find /`). `tokenizeCommand()` only splits on whitespace and
 * quotes, so without this extra split step a `find` immediately following
 * one of these characters stays fused into the previous token (e.g. the
 * single token `/tmp;find` or `$(find`) and is never recognized as a `find`
 * invocation — a real, exploitable bypass of Rule 5 (issue #2034 review
 * finding SEC-1). Declared here (above `try { await main(); }`) for the
 * same temporal-dead-zone reason as `FIND_ROOT_TOKEN_RE` above.
 */
const SHELL_METACHAR_SPLIT_RE = /[;&|()$`]+/;

// ---------------------------------------------------------------------------
// Rule 8 constants (issue #2856)
//
// Rule 7 is intentionally reserved for the mktemp-discipline guard from
// issue #2686, which exists on milestone/engine-v2-harness but has not yet
// reached staging (tracked by #2857). That guard is already written, reviewed,
// and hardened by a follow-up fix on that branch; taking its number here would
// force #2857 to renumber already-reviewed code during a cross-branch
// recovery. The gap on staging is deliberate — do not reuse the number.
//
// Declared here — above the top-level `await main()` call — for the same
// temporal-dead-zone reason documented for the Rule 5 constants above: a
// `const` declared textually after that `await` is still in its TDZ when
// `main()` first runs, and reading it from `checkRmDangerousTarget()` would
// throw a ReferenceError straight into main()'s fail-open catch, silently
// defeating the rule while every test still passes.
// ---------------------------------------------------------------------------

/**
 * Match an `rm`/`rmdir` target that Claude Code's built-in "Dangerous rm
 * operation" gate hard-stops on as being "on critical path" (at most one
 * path segment below the filesystem root) or "on working directory or its
 * ancestor" (`.` / `..`).
 *
 * Branch 1 — root-anchored, at most one segment deep: `/`, `//`, `/probe.txt`,
 * `/c`, `/tmp/`, `/*`. In practice this is overwhelmingly a missing slash —
 * `/probe.txt` written where `/tmp/probe.txt` was meant.
 *
 * Branch 2 — the working directory or its parent: `.`, `..`.
 *
 * BOTH branches carry their optional trailing-slash form, added here in the
 * same commit. Rule 5's analogous regex needed two separate follow-up PRs
 * (#2113, then P1 #2213) precisely because a trailing-slash variant was added
 * to one alternative and not its sibling — `/c/` and then `/./`, `/../` each
 * reached the identical dangerous shape while being wrongly ALLOWED. Any
 * future widening of one branch must be applied to the other in the same
 * change.
 *
 * Deliberately does NOT match anything two or more segments deep:
 * `/tmp/pr_a.txt`, `./build/out.js`, and `/c/Users/.../repo` are ordinary
 * targets and must be allowed.
 */
const RM_DANGEROUS_TARGET_RE = /^(?:\/[^/]*\/?|\.{1,2}\/?)$/;

/**
 * Match an `rm`/`rmdir` target of the form `$VAR/<suffix>` or `${VAR}/<suffix>`
 * — the shape the built-in gate reports as "on possibly-empty variable path".
 * If `VAR` is unset the target expands to a root-anchored path (`$UNSET/*`
 * becomes `/*`), which is the critical-path case with an extra step.
 *
 * Capture group 1 is the variable name, used to check whether it was assigned
 * earlier in the same command string (see `isVariableAssignedInCommand()`).
 *
 * The trailing `/` is load-bearing and is what keeps this branch narrow: a
 * bare `rm -f "$BODY_FILE"` expands to `rm -f ""` when unset, which is
 * harmless, and is the single most common cleanup shape in this pipeline.
 * Only a variable followed by a path separator can synthesize a root path.
 */
const RM_VARIABLE_ROOT_TARGET_RE = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?\/.+$/;

// These path variables are initialized by the shell, runner, or ForgeDock
// before an agent command runs, so they cannot be the unset-variable shape
// this branch guards against.
const RM_EXTERNALLY_ASSIGNED_VARIABLES = new Set([
  "HOME",
  "PWD",
  "OLDPWD",
  "TMPDIR",
  "TMP",
  "TEMP",
  "REPO_PATH",
  "FORGE_HOME",
  "RUNNER_TEMP",
  "GITHUB_WORKSPACE",
]);

/**
 * Command names this rule anchors on, in command position only.
 */
const RM_COMMAND_NAMES = new Set(["rm", "rmdir"]);

/**
 * Leading tokens that precede the real command name and must be stripped
 * before command-position anchoring: `sudo`, `doas`, and `env`.
 */
const RM_COMMAND_PREFIXES = new Set(["sudo", "doas", "env"]);

/**
 * `sudo` short flags that consume the following token as their value, so the
 * value is not mistaken for the command name (`sudo -u root rm ...`).
 */
const SUDO_VALUE_FLAGS = new Set(["-u", "-g", "-p", "-C", "-h", "-r", "-t"]);

/**
 * A leading `NAME=value` environment assignment in command position.
 */
const ENV_ASSIGNMENT_TOKEN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * Shell characters that separate one command from the next. Unlike
 * `SHELL_METACHAR_SPLIT_RE` this deliberately EXCLUDES `$`, because Rule 8
 * has to read `$SOMEDIR/*` as an intact target token — splitting on `$` would
 * destroy the variable branch entirely. A trailing `$` left over from a
 * command-substitution opener (`$(`) is stripped separately by
 * `extractCommandSegments()`.
 */
const RM_SEGMENT_SPLIT_RE = /[;&|`]+|\$\(/;

/**
 * Match a heredoc redirection and capture its delimiter, so heredoc BODIES can
 * be excluded from command-position scanning. Handles `<<EOF`, `<<-EOF`,
 * `<<'EOF'`, and `<<"EOF"`.
 *
 * This matters more for this rule than it did for Rule 5: `rm` appears in far
 * more prose than `find` does — issue bodies, PR comments, and the
 * documentation of this very rule are routinely piped to `gh` through a
 * heredoc. Scanning a heredoc body would deny the pipeline's own reporting.
 * The command line AFTER the heredoc terminator is still scanned, which is
 * exactly the stall shape reported in #2843.
 */
const HEREDOC_OPEN_RE = /(<<-?)\s*(?:'([^']+)'|"([^"]+)"|([A-Za-z_][A-Za-z0-9_]*))/;

// ---------------------------------------------------------------------------
// Rule 7 constants (issue #2686) — content-staging temp-path (mktemp) guard.
// ---------------------------------------------------------------------------

const CONTENT_STAGING_FLAGS = new Set(["--body-file", "--notes-file"]);
const CONTENT_STAGING_SHORT_FLAG = "-F";
const COLLISION_SAFE_MARKERS = [
  /mktemp/i,
  /\$\$/,
  /\$\{?RANDOM\b/,
  /X{3,}/,
  /\$\(\s*date\b/i,
  /%date%/i,
];
const SAFE_TEMP_ROOT_RE =
  /(^|[/\\])\.forgedock[/\\]tmp(?:[/\\]|$)|[/\\][0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}[/\\]scratchpad(?:[/\\]|$)/i;
const SYSTEM_TMP_POSIX_RE = /^\/tmp\//;
const SYSTEM_TMP_ENV_RE = /^\$\{?TMPDIR\b[^/\\]*[/\\]/i;
const SYSTEM_TMP_WIN_RE = /^%(?:TEMP|TMP)%[/\\]/i;

// ---------------------------------------------------------------------------
// Attribution guard constants (Rule 6)
// Declared here — above the top-level `await main()` call — so they are
// initialized before the hook runs, for the same temporal-dead-zone reason
// documented for the Rule 5 constants above. `checkAttribution` (a hoisted
// function declaration) is defined further down, but the const values it
// closes over must exist at call time or the reference throws into the
// fail-open catch, silently defeating the rule.
// ---------------------------------------------------------------------------

/**
 * Canonical ForgeDock signature line. The single source of truth for the
 * pipeline's brand footer — command specs (work-on/review, review-pr,
 * work-on/investigate) render this same wording. Kept here so the enforcement
 * message can quote the exact replacement the agent should use.
 */
const FORGEDOCK_SIGNATURE =
  "⚒️ Orchestrated with [ForgeDock](https://github.com/RapierCraftStudios/ForgeDock) — state, scheduling, review, and memory on GitHub.";

/**
 * Markers of the Claude Code harness default attribution. These are the exact
 * signatures the assistant appends by default to commits and PR bodies; none
 * of them belong in a repo's public commit/PR/issue history when the work is
 * produced by the ForgeDock pipeline.
 *
 * Matching is case-insensitive and scoped (below) to commands that actually
 * write a commit message or a GitHub body/comment, so mentions of "Claude
 * Code" in unrelated commands (docs edits, greps) never trip this rule.
 */
const AI_ATTRIBUTION_MARKERS = [
  /generated\s+with\s+\[?claude\s+code/i, // "🤖 Generated with [Claude Code](...)" / "Generated with Claude Code"
  /co-authored-by:\s*claude/i,            // "Co-Authored-By: Claude ..."
  /noreply@anthropic\.com/i,              // the anthropic co-author trailer email
];

/**
 * Commands that carry a commit message or a GitHub body/comment — the only
 * surfaces where an attribution footer can be persisted to history.
 */
const ATTRIBUTION_SCOPED_COMMANDS = [
  /git\s+commit\b/,
  /gh\s+pr\s+(?:create|edit|comment)\b/,
  /gh\s+issue\s+(?:create|edit|comment)\b/,
];

// ---------------------------------------------------------------------------
// Main — fail-open wrapper
// ---------------------------------------------------------------------------

try {
  await main();
} catch {
  // Fail open — never block a tool call due to a hook error.
  process.exit(0);
}

async function main() {
  const raw = await readStdin();
  if (!raw.trim()) { process.exit(0); return; }

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    process.exit(0); return;
  }

  if (payload.hook_event_name !== "PreToolUse") { process.exit(0); return; }

  const toolName = payload.tool_name || "";
  const toolInput = payload.tool_input || {};

  // Only intercept Bash tool calls.
  if (toolName !== "Bash") { process.exit(0); return; }

  const command = String(toolInput.command || "");

  // --- Rule 5: Filesystem-root `find` guard ---
  // Deliberately checked BEFORE the isForgeDockManagedCwd() gate below — a
  // root-anchored `find` is a universal footgun with no legitimate use in
  // any directory (managed or not), and must fire inside git worktrees,
  // which typically carry no forge.yaml/.forgedock marker (issue #2034).
  const findRootViolation = checkFindRoot(command);
  if (findRootViolation) {
    process.stderr.write(findRootViolation);
    process.exit(2);
    return;
  }

  // --- Rule 7: content-staging temp-path (mktemp) guard ---
  const tempStagingViolation = checkTempPathStaging(command);
  if (tempStagingViolation) {
    process.stderr.write(tempStagingViolation);
    process.exit(2);
    return;
  }

  // --- Rule 8: Dangerous `rm` target guard ---
  // Deliberately checked BEFORE the isForgeDockManagedCwd() gate below, for
  // the same reason as Rule 5 — and more acutely. Agents stage temp files
  // from git worktrees and scratch directories that carry no
  // forge.yaml/.forgedock marker, and those are exactly the contexts where
  // the built-in "Dangerous rm operation" gate stalls an unattended run. A
  // dispatch placed after the gate would guard nothing where it matters
  // (issue #2856).
  const rmTargetViolation = checkRmDangerousTarget(command);
  if (rmTargetViolation) {
    process.stderr.write(rmTargetViolation);
    process.exit(2);
    return;
  }

  // --- Rule 9: Main-checkout mutation guard (issue #3650) ---
  // Deliberately BEFORE the managed-cwd gate: pipeline workers run with cwd = a linked worktree (no
  // forge.yaml), and `git -C <main> ...` from there is the case this rule exists for.
  const mainCheckoutViolation = checkMainCheckoutMutation(command);
  if (mainCheckoutViolation) {
    if (process.env.FORGE_ENFORCE_MAIN_CHECKOUT_GIT !== "0") {
      process.stderr.write(mainCheckoutViolation);
      process.exit(2);
      return;
    }
    // Advisory only when the operator opts out with FORGE_ENFORCE_MAIN_CHECKOUT_GIT=0 (#3873).
    process.stderr.write("WARNING (advisory, not blocked): " + mainCheckoutViolation.replace(/^BLOCKED: /, ""));
  }

  // Only enforce Rules 1-4 and 6 inside a ForgeDock-managed project — this hook
  // installs globally (~/.claude/settings.json), so without this guard those
  // rules would fire in every unrelated repo on the machine (issue #1591).
  // #6486: the forge:hold release runs only on an allow path, after every rule above had its chance to block.
  if (!(await isForgeDockManagedCwd())) { releaseOnPrCreate(command); process.exit(0); return; }

  // --- Rule 1: PR branch target validation ---
  const prViolation = await checkPrTarget(command);
  if (prViolation) {
    process.stderr.write(prViolation);
    process.exit(2);
    return;
  }

  // --- Rule 2: Label transition validation ---
  const labelViolation = checkLabelTransition(command);
  if (labelViolation) {
    process.stderr.write(labelViolation);
    process.exit(2);
    return;
  }

  // --- Rule 2b (#6493): an epic of a gated milestone is not closed past the acceptance gate ---
  const epicViolation = checkEpicClose(command);
  if (epicViolation) {
    process.stderr.write(epicViolation);
    process.exit(2);
    return;
  }

  // --- Rule 3: Declared precondition checks (forge-invariants.yaml) ---
  const preconditionViolation = await checkDeclaredPreconditions(command);
  if (preconditionViolation) {
    process.stderr.write(preconditionViolation);
    process.exit(2);
    return;
  }

  // --- Rule 4: Gist visibility guard ---
  const gistViolation = checkGistVisibility(command);
  if (gistViolation) {
    process.stderr.write(gistViolation);
    process.exit(2);
    return;
  }

  // --- Rule 6: Attribution guard ---
  const attributionViolation = checkAttribution(command);
  if (attributionViolation) {
    process.stderr.write(attributionViolation);
    process.exit(2);
    return;
  }

  releaseOnPrCreate(command);
  process.exit(0);
}

// ---------------------------------------------------------------------------
// Rule 3: Declared precondition checks (forge-invariants.yaml)
// ---------------------------------------------------------------------------

/**
 * Check declared pretooluse-scope invariants from forge-invariants.yaml.
 *
 * Currently evaluates the branch_must_exist_on_remote precondition for:
 *   - git checkout <branch>
 *   - git worktree add <path> [-b <branch>] <base>
 *   - git switch <branch>
 *
 * Wrapped in a try/catch in the caller (main()) — fail-open on any error.
 *
 * @param {string} command
 * @returns {Promise<string|null>} Error message or null if allowed.
 */
async function checkDeclaredPreconditions(command) {
  // Only intercept git commands that reference a branch.
  const isCheckout = /git\s+(?:checkout|switch)/.test(command) &&
    !/git\s+checkout\s+-[bf]/.test(command); // -b creates new branch (no check needed)
  const isWorktreeAdd = /git\s+worktree\s+add/.test(command);

  if (!isCheckout && !isWorktreeAdd) return null;

  // Extract branch name from command.
  let branch = null;
  if (isCheckout) {
    // git checkout <branch> or git switch <branch>
    // Avoid matching flags: skip tokens starting with -
    const m = command.match(/git\s+(?:checkout|switch)\s+(?:--\s+)?([^\s-][^\s]*)/);
    if (m) branch = m[1];
  } else if (isWorktreeAdd) {
    // git worktree add <path> <base> — base is typically origin/<branch> or just <branch>
    // Also handle: git worktree add <path> -b <new-branch> <base>
    const tokens = tokenizeCommand(command).map((t) => t.value);
    // Find -b flag if present (new branch — no remote check needed)
    const bIdx = tokens.indexOf("-b");
    if (bIdx !== -1) return null; // creating new branch — no remote existence check
    // Otherwise the last non-option argument after 'add' and path is the base
    const addIdx = tokens.findIndex((t) => t === "add");
    if (addIdx !== -1 && addIdx + 2 < tokens.length) {
      const base = tokens[addIdx + 2];
      // base may be 'origin/<branch>' — strip the remote prefix
      branch = base.replace(/^origin\//, "");
    }
  }

  if (!branch || branch.startsWith("-") || branch === "HEAD") return null;

  // Load invariants (cached after first load).
  const { module, decls } = await getInvariants();
  if (!module || !decls?.length) return null;

  // Evaluate the branch_must_exist precondition.
  const result = await module.checkPrecondition(decls, "branch_must_exist_on_remote", { branch });
  if (!result.ok) {
    return module.formatViolation(result) + "\n";
  }
  return null;
}

// ---------------------------------------------------------------------------
// Project-scope guard (issue #1591)
// ---------------------------------------------------------------------------

/**
 * Determine whether the current working directory is a ForgeDock-managed
 * project — i.e. whether pipeline enforcement rules should apply here at
 * all. This hook installs into the user's global `~/.claude/settings.json`,
 * so it fires for every Bash call in every repo unless explicitly scoped.
 *
 * Reuses `bin/registry.mjs::resolveState`, the same primitive
 * `bin/hooks/session-start.mjs` already uses to decide whether to inject
 * ForgeDock context — a directory is managed iff it has a `forge.yaml` or
 * `.forgedock` marker (and hasn't been explicitly opted out).
 *
 * Fail-open: if `registry.mjs` cannot be dynamically imported (broken
 * install, missing file), falls back to a direct `forge.yaml`/`.forgedock`
 * existence check on cwd. If even that throws, returns false (no
 * enforcement) rather than letting an error propagate — consistent with
 * this hook's overall fail-open contract.
 *
 * @returns {Promise<boolean>}
 */
async function isForgeDockManagedCwd() {
  const cwd = process.cwd();
  try {
    const { resolveState } = await import(
      pathToFileURL(join(FORGE_HOME, "bin", "registry.mjs")).href
    );
    return resolveState(cwd) === "managed-active";
  } catch {
    try {
      return existsSync(join(cwd, "forge.yaml")) || existsSync(join(cwd, ".forgedock"));
    } catch {
      return false;
    }
  }
}

// ---------------------------------------------------------------------------
// Rule 1: PR branch target validation
// ---------------------------------------------------------------------------

/**
 * Resolve the `owner/repo` a `gh pr create` command targets: `-R`/`--repo`,
 * else the cwd's `origin` remote. Lower-cased; null when unresolvable.
 *
 * @param {string} command
 * @returns {string|null}
 */
function resolvePrTargetRepo(command) {
  const slug = (v) => {
    const m = String(v || "").trim().match(/([^/:\s]+)\/([^/\s]+?)(?:\.git)?\/?$/);
    return m ? `${m[1]}/${m[2]}`.toLowerCase() : null;
  };
  const flagged = extractFlag(command, "--repo") || extractFlag(command, "-R");
  if (flagged) return slug(flagged);
  try {
    const { execFileSync: exec } = _require("child_process");
    return slug(exec("git", ["remote", "get-url", "origin"], {
      encoding: "utf-8",
      stdio: ["pipe", "pipe", "pipe"],
      timeout: 5000,
    }));
  } catch {
    return null;
  }
}

/**
 * `owner/repo` of the forge.yaml in cwd (project.owner / project.repo),
 * lower-cased; null when absent or unreadable.
 *
 * @returns {Promise<string|null>}
 */
async function configuredRepoSlug() {
  try {
    const raw = _require("fs").readFileSync(join(process.cwd(), "forge.yaml"), "utf-8");
    const { parseForgeYaml } = await import(
      pathToFileURL(join(FORGE_HOME, "bin", "forge-utils.mjs")).href
    );
    const { owner, repo } = parseForgeYaml(raw)?.project ?? {};
    return owner && repo ? `${owner}/${repo}`.toLowerCase() : null;
  } catch {
    return null;
  }
}

/**
 * Check whether a gh pr create command targets a forbidden base branch.
 *
 * Allows staging → main PRs (the deploy path) by detecting --head staging
 * or falling back to the current git branch. Feature branches targeting
 * main are still hard-blocked.
 *
 * @param {string} command
 * @returns {Promise<string|null>} Error message to show, or null if allowed.
 */
async function checkPrTarget(command) {
  // Only check gh pr create commands.
  if (!/gh\s+pr\s+create/.test(command)) return null;

  const base = extractFlag(command, "--base") || extractFlag(command, "-B");
  if (!base) return null; // no --base flag — gh will use the default

  if (FORBIDDEN_PR_BASES.includes(base.toLowerCase())) {
    // The staging/milestone rule only governs the configured forge repo; a PR
    // to a positively-identified other repo may legitimately target main.
    const target = resolvePrTargetRepo(command);
    const configured = await configuredRepoSlug();
    if (target && configured && target !== configured) return null;

    // Allow staging → main (the deploy path, not a pipeline violation).
    const head = extractFlag(command, "--head") || extractFlag(command, "-H") || currentGitBranch();
    if (head && /^staging$/.test(head)) {
      return null; // deploy flow — allowed
    }
    // #5709: a snapshot release branch (release/<id>, cut by the snapshot-release path) is also a deploy head.
    if (head && /^release\/[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9._-]+)*$/.test(head)) {
      return null;
    }

    return [
      `[ForgeDock] BLOCKED: PR targets "${base}" — pipeline rule violation.`,
      ``,
      `PRs MUST target "staging" (fast lane) or "milestone/<slug>" (feature lane).`,
      `A PR to "${base}" is a hard pipeline violation. Fix the --base flag.`,
      ``,
      `Allowed targets: staging | milestone/<slug>`,
      `Exception: staging → main (deploy flow) is allowed.`,
    ].join("\n");
  }

  // Warn if the base doesn't match expected patterns, but don't hard-block
  // (the project may have custom branch names).
  return null;
}

// ---------------------------------------------------------------------------
// Rule 2: Label transition validation
// ---------------------------------------------------------------------------

/**
 * #6493: refuse `gh issue close` of an epic whose milestone is gated by feature acceptance (`acceptance gate --stage close`),
 * so an orchestrator FORGE:DECISION close cannot bypass the gate. Fails open when the issue or repo cannot be read (the engine
 * paths fail closed); blocks only when the gate itself reports BLOCKED.
 * @param {string} command
 * @returns {string|null}
 */
function checkEpicClose(command) {
  const m = command.match(/gh\s+issue\s+close\s+#?(\d+)/);
  if (!m) return null;
  const repo = extractFlag(command, "-R") || extractFlag(command, "--repo");
  const view = spawnSync("gh", ["issue", "view", m[1], "--json", "labels,milestone", ...(repo ? ["-R", repo] : [])], { encoding: "utf-8", timeout: 8000 });
  if (view.status !== 0) return null;
  let iss; try { iss = JSON.parse(view.stdout); } catch { return null; }
  if (!(iss.labels ?? []).some((l) => (typeof l === "string" ? l : l?.name) === "epic") || !iss.milestone?.title) return null;
  const repoName = repo || (spawnSync("gh", ["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"], { encoding: "utf-8", timeout: 8000 }).stdout || "").trim();
  if (!repoName) return null;
  const mod = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "..", "lean", "acceptance.mjs")).href;
  const gate = spawnSync(process.execPath, ["--input-type=module", "-e", `const m = await import(${JSON.stringify(mod)}); process.exit(await m.acceptanceFromCli(["gate", "--milestone", ${JSON.stringify(iss.milestone.title)}, "--stage", "close", "--repo", ${JSON.stringify(repoName)}]));`], { encoding: "utf-8", timeout: 60000 });
  if (gate.status !== 1) return null;
  return [`[ForgeDock] BLOCKED: epic #${m[1]} cannot be closed: the feature-acceptance gate (--stage close) is not met.`, ``, (gate.stdout || "").trim()].join("\n");
}

/**
 * Check whether a gh issue edit --add-label command represents a valid
 * label state-machine transition.
 *
 * Reads the current workflow labels from GitHub via `gh issue view` and
 * validates that the new label is a legal successor in the state machine.
 * Falls back to allow (exit 0) on a `gh` CLI error for ordinary transitions,
 * so the hook stays resilient to transient `gh`/network failures. The one
 * exception (#2347): when the attempted transition is to `workflow:invalid`
 * (`mayNeedEvidence`), the same lookup also fetches the reversal-evidence
 * comments required by the evidence gate below — a `gh` error there fails
 * *closed* instead, so a transient CLI error can never silently bypass the
 * evidence gate the way a blanket fail-open would.
 *
 * @param {string} command
 * @returns {string|null} Error message to show, or null if allowed.
 */
function checkLabelTransition(command) {
  // Only check gh issue edit commands that add labels.
  if (!/gh\s+issue\s+edit/.test(command)) return null;
  if (!command.includes("--add-label")) return null;

  const newLabel = extractFlag(command, "--add-label");
  if (!newLabel) return null;
  if (!newLabel.startsWith(WORKFLOW_LABEL_PREFIX)) return null; // non-workflow label, skip

  // The new label must be a known workflow label.
  if (!Object.prototype.hasOwnProperty.call(LABEL_TRANSITIONS, newLabel) &&
      !Object.values(LABEL_TRANSITIONS).some((arr) => arr.includes(newLabel))) {
    return null; // unknown workflow label — don't block
  }

  // Extract the issue number from the command.
  // Supports: `gh issue edit 123`, `gh issue edit #123`, `-R repo` or positional
  const issueNumM = command.match(/gh\s+issue\s+edit\s+(?:#?(\d+)|(\d+))/);
  if (!issueNumM) return null; // can't determine issue — fail-open
  const issueNum = issueNumM[1] || issueNumM[2];

  // Extract repo (-R flag) if present.
  const repoFlag = extractFlag(command, "-R") || extractFlag(command, "--repo");

  // Read current labels from GitHub synchronously. Also fetch comments when
  // the requested transition is one that requires reversal evidence (see
  // EVIDENCE_REQUIRED_FOR_INVALID_FROM) — deferred to a single conditional
  // extra field so the common case (any other transition) stays a
  // labels-only fetch, unchanged from before #2326.
  let currentWorkflowLabel = null;
  let comments = null;
  const mayNeedEvidence = newLabel === "workflow:invalid";
  try {
    const { execFileSync: exec } = _require("child_process");
    const fields = mayNeedEvidence ? "labels,comments" : "labels";
    const args = ["issue", "view", issueNum, "--json", fields];
    if (repoFlag) { args.push("-R", repoFlag); }
    const out = exec("gh", args, {
      encoding: "utf-8",
      stdio: ["pipe", "pipe", "pipe"],
      timeout: 8000,
    });
    const parsed = JSON.parse(out);
    const labels = Array.isArray(parsed.labels)
      ? parsed.labels.map((l) => (typeof l === "string" ? l : l.name))
      : [];
    // Find the current workflow label (the most specific one, last wins).
    for (const lbl of labels) {
      if (lbl.startsWith(WORKFLOW_LABEL_PREFIX)) {
        currentWorkflowLabel = lbl;
      }
    }
    if (mayNeedEvidence) {
      comments = Array.isArray(parsed.comments) ? parsed.comments : [];
    }
  } catch {
    if (mayNeedEvidence) {
      // #2347: the lookup that failed is the same one that would have
      // fetched the reversal-evidence comments for the workflow:invalid
      // evidence gate (#2326/#2332). Fail closed here instead of silently
      // allowing an unverified workflow:invalid transition through.
      return [
        `[ForgeDock] BLOCKED: Unable to verify workflow:invalid evidence (gh CLI error).`,
        ``,
        `Attempted transition: → "workflow:invalid"`,
        ``,
        `This transition requires verifying a posted reversal comment, but the`,
        `"gh issue view" lookup used to fetch that evidence failed. Failing`,
        `closed rather than silently bypassing the evidence gate.`,
        ``,
        `This is transient, not permanent: retry once "gh issue view ${issueNum}"`,
        `succeeds again (e.g. after a network blip or rate-limit reset).`,
      ].join("\n");
    }
    return null; // gh CLI error on an ordinary transition — fail-open
  }

  if (!currentWorkflowLabel) {
    // No current workflow label — allow any workflow label to be added.
    return null;
  }

  // Terminal labels cannot be transitioned away from.
  if (isTerminalLabel(currentWorkflowLabel)) {
    return [
      `[ForgeDock] BLOCKED: Label transition violation.`,
      ``,
      `Issue is in terminal state "${currentWorkflowLabel}" — no further transitions allowed.`,
      `Attempted to add: "${newLabel}"`,
      ``,
      `Terminal states (${Object.keys(LABEL_TRANSITIONS).filter((k) => LABEL_TRANSITIONS[k].length === 0).join(", ")}) are final.`,
    ].join("\n");
  }

  // Validate the transition against the state machine.
  const allowed = LABEL_TRANSITIONS[currentWorkflowLabel] || null;
  if (allowed === null) {
    // Current state not in map — unknown. Other transitions stay fail-open,
    // but workflow:invalid must still clear the evidence gate (#3565) so a
    // state added without a hook update cannot bypass #2326.
    return checkInvalidReversalEvidence(newLabel, currentWorkflowLabel, comments, true);
  }
  if (!allowed.includes(newLabel)) {
    return [
      `[ForgeDock] BLOCKED: Invalid label transition.`,
      ``,
      `Current workflow state: "${currentWorkflowLabel}"`,
      `Attempted transition: → "${newLabel}"`,
      `Allowed next states  : ${allowed.length > 0 ? allowed.map((s) => `"${s}"`).join(", ") : "(none — terminal)"}`,
      ``,
      `Fix: check the pipeline phase and apply the correct next workflow label.`,
    ].join("\n");
  }

  // Evidence precondition (#2326): reaching workflow:invalid from
  // ready-to-build/building/in-review is structurally allowed above, but
  // still gated against *casual* invalidation — see checkInvalidReversalEvidence()
  // below for the full rationale and evidence requirements.
  const evidenceError = checkInvalidReversalEvidence(newLabel, currentWorkflowLabel, comments);
  if (evidenceError) return evidenceError;

  return null; // valid transition — allow
}

/**
 * Evidence precondition (#2326): reaching workflow:invalid from
 * ready-to-build/building/in-review is structurally allowed by the label
 * transition state machine, but still gated against *casual* invalidation —
 * a bare relabel with no paper trail is blocked. Require a posted reversal
 * comment (a second FORGE:INVESTIGATOR annotation carrying "**Verdict**:
 * INVALID") already on the issue before allowing the transition through,
 * from a trusted author (issue #2332 — marker text alone is forgeable by
 * anyone who can comment on a public issue; see
 * TRUSTED_REVERSAL_AUTHOR_ASSOCIATIONS).
 *
 * Extracted from checkLabelTransition() (issue #2453) as a separable
 * sub-concern — same inputs/outputs, no behavior change.
 *
 * @param {string} newLabel
 * @param {string|null} currentWorkflowLabel
 * @param {Array|null} comments
 * @param {boolean} [unknownSource=false] Current state is not in LABEL_TRANSITIONS; gate anyway (#3565).
 * @returns {string|null} Error message to show, or null if allowed.
 */
function checkInvalidReversalEvidence(newLabel, currentWorkflowLabel, comments, unknownSource = false) {
  if (newLabel === "workflow:invalid" && (unknownSource || EVIDENCE_REQUIRED_FOR_INVALID_FROM.has(currentWorkflowLabel))) {
    if (!hasInvalidReversalEvidence(comments)) {
      return [
        `[ForgeDock] BLOCKED: workflow:invalid requires reversal evidence.`,
        ``,
        `Current workflow state: "${currentWorkflowLabel}"`,
        `Attempted transition: → "workflow:invalid"`,
        ``,
        `This transition is allowed only when the issue carries a posted reversal:`,
        `a FORGE:INVESTIGATOR comment with "**Verdict**: INVALID" documenting the`,
        `evidence that disproved the original premise (see #2312 for the pattern),`,
        `posted by an author with a trusted authorAssociation (OWNER, MEMBER, or`,
        `COLLABORATOR — see #2332). A comment matching the marker text from any`,
        `other commenter does not satisfy this gate.`,
        ``,
        `Fix: post the corrected investigation report first (verdict INVALID, with`,
        `evidence, from a trusted account), then retry this label transition.`,
      ].join("\n");
    }
  }

  return null; // no evidence required, or evidence present — allow
}

// ---------------------------------------------------------------------------
// Rule 4: Gist visibility guard (issue #1729)
// ---------------------------------------------------------------------------

/**
 * Check whether a gh gist create command uses the --public flag.
 *
 * Pipeline gists (FORGE:KNOWLEDGE_GIST, FORGE:MILESTONE_INDEX, FORGE:PRIOR_GIST,
 * FORGE:MEMORY_INDEX) MUST be secret. Passing --public to gh gist create publishes
 * investigation findings — root causes, file paths, security details — to a
 * world-readable URL. gh gist create is secret by default; this rule blocks any
 * explicit --public override so a future spec edit cannot reintroduce a public gist.
 *
 * Override: FORGE_ALLOW_PUBLIC_GIST=1 in the operator's shell environment.
 * This env var must be set BEFORE starting Claude Code — it is read from process.env
 * at hook startup, not from the tool payload, so agents cannot bypass it by setting
 * the variable via a Bash tool call in the same session.
 *
 * @param {string} command
 * @returns {string|null} Error message to show, or null if allowed.
 */
function checkGistVisibility(command) {
  // Only check gh gist create commands.
  if (!/gh\s+gist\s+create/.test(command)) return null;

  // Allow operator override via env var.
  if (process.env.FORGE_ALLOW_PUBLIC_GIST === "1") return null;

  // Check for --public flag (space form, equals form, and standalone --public).
  // extractFlag handles --public=value; for the bare boolean flag --public we
  // additionally check whether "--public" appears as a standalone token.
  const tokens = tokenizeCommand(command);
  const hasPublicFlag = tokens.some(({ value }) => value === "--public") ||
    extractFlag(command, "--public") !== null;

  if (hasPublicFlag) {
    return [
      `[ForgeDock] BLOCKED: gh gist create --public is a pipeline violation.`,
      ``,
      `Pipeline gists (FORGE:KNOWLEDGE_GIST, FORGE:MILESTONE_INDEX, FORGE:PRIOR_GIST,`,
      `FORGE:MEMORY_INDEX) MUST be created secret. Passing --public publishes`,
      `investigation findings — root causes, file paths, security details — to a`,
      `world-readable URL. Remove the --public flag (gh gist create is secret by default).`,
      ``,
      `Exception: set FORGE_ALLOW_PUBLIC_GIST=1 in your shell environment BEFORE`,
      `starting Claude Code if you intentionally need a public gist.`,
    ].join("\n");
  }

  return null;
}

// ---------------------------------------------------------------------------
// Rule 5: Filesystem-root `find` guard (issue #2034)
// ---------------------------------------------------------------------------

/**
 * Break each unquoted token from `tokenizeCommand()` on shell metacharacters
 * (`;`, `&`, `|`, `(`, `)`, `$`, `` ` ``) to recover `find` as its own
 * logical token even when it was written with no separating whitespace from
 * a command separator or a command-substitution opener (`$(find ...)`).
 *
 * A token is only passed through UNSPLIT (treated as inert argument text —
 * e.g. a `--body` value that merely *mentions* `find /` in prose) when its
 * quoting actually spans EMBEDDED WHITESPACE, proving the quotes were used
 * to glue multiple real words into one argument. `quoted` alone is NOT a
 * sufficient signal: `tokenizeCommand()` sets `quoted = true` the moment ANY
 * quote character appears anywhere in a token, including a degenerate empty
 * pair (`""`, `''`) glued onto otherwise-unquoted text. A command like
 * `cd /tmp;""find /` tokenizes to a single token `/tmp;find` flagged
 * `quoted: true` even though nothing was actually protected by the empty
 * quotes — real shells treat `""find` as the plain word `find`. Passing
 * that token through unsplit hid `find` inside `/tmp;find`, which never
 * exact-matches `"find"` in `checkFindRoot()`, bypassing the guard (issue
 * #2059). This mirrors the exact discriminator `extractFlag()` already uses
 * for the same class of decoy (issues #1519, #1591): "was quoted at all" is
 * the wrong test; "does the token contain embedded whitespace" is right.
 *
 * @param {string} command
 * @returns {string[]} Flattened list of logical token strings, in order.
 */
/**
 * The embedded-whitespace discriminator shared by `extractLogicalTokens()`
 * (Rule 5) and `extractCommandSegments()` (Rule 8).
 *
 * A token counts as INERT argument text — text that must be passed through
 * unsplit, because its quoting proves it was meant as one opaque argument
 * rather than as shell syntax — only when the quoting actually spans embedded
 * whitespace. `quoted` alone is NOT sufficient: `tokenizeCommand()` sets it
 * the moment ANY quote character appears, including a degenerate empty pair
 * (`""`, `''`) glued onto otherwise-unquoted text, which is how `cd /tmp;""find /`
 * bypassed Rule 5 (issue #2059).
 *
 * Deliberately defined ONCE and called from both extractors. Two
 * independently-derived copies of this predicate is the exact failure mode of
 * issue #2213 (P1), where a regex alternation was widened on one branch and
 * not on its sibling, leaving a live bypass behind an apparently-fixed guard.
 *
 * @param {{value: string, quoted: boolean}} token
 * @returns {boolean}
 */
function isInertQuotedToken({ value, quoted }) {
  return Boolean(quoted) && /\s/.test(value);
}

function extractLogicalTokens(command) {
  const raw = tokenizeCommand(command);
  const logical = [];
  for (const token of raw) {
    const { value } = token;
    if (isInertQuotedToken(token)) {
      logical.push(value);
      continue;
    }
    for (const piece of value.split(SHELL_METACHAR_SPLIT_RE)) {
      if (piece.length > 0) logical.push(piece);
    }
  }
  return logical;
}

/**
 * Check whether a Bash command contains a `find` invocation whose search
 * root is the filesystem root (`/`), a bare Git-Bash drive mount (`/c`,
 * `/d`, ...), a trailing-slash drive mount (`/c/`), or a dot/double-slash
 * root variant (`/.`, `/..`, `//`). On Windows Git Bash, `/` spans every
 * mounted drive, so a root-anchored `find` never terminates and accumulates
 * as an orphaned, CPU-exhausting process (issue #2034 — #1984 was a narrow
 * precursor fix that only patched a single call site + added a prose
 * guardrail; this is the systemic, deterministic follow-up. Issue #2113
 * widened the root-token match to also cover the trailing-slash/dot
 * variants, which reach the identical whole-drive scan but were not
 * originally matched by `FIND_ROOT_TOKEN_RE`).
 *
 * Scans ALL logical tokens for a `find` occurrence (not just the first word
 * of the command), so it catches `find` appearing after `&&`, `;`, `|`, a
 * command-substitution opener (`$(find ...)`), or backticks — not just a
 * command that starts with `find`. Matching is case-insensitive on the
 * command name (Windows resolves `Find`/`FIND` to the same binary as
 * `find`) but NOT on the root-path token itself (POSIX paths are
 * case-sensitive). Uses `extractLogicalTokens()` (quote-aware, and
 * metacharacter-aware) so flag-shaped or path-shaped text embedded inside
 * an unrelated quoted `--title`/`--body` value is never misread as a real
 * `find` invocation (same class of decoy documented for `extractFlag()` —
 * issues #1519, #1591), while a `find` glued to a shell metacharacter with
 * no whitespace is still caught (issue #2034 review finding SEC-1/SEC-2).
 *
 * For each `find` token found, the search root is taken as the first
 * following token that is not itself a `find` option (an option either
 * starts with `-` or is `!` — `find`'s own root argument is always a bare
 * positional path, never flag-shaped; the grouping operators `(`/`)` are
 * shell metacharacters already stripped out by `extractLogicalTokens()`).
 * Only an EXACT match against `FIND_ROOT_TOKEN_RE` blocks — `find
 * /c/Users/.../repo -maxdepth 2 -name x` and `find "$REPO_PATH" ...` are
 * legitimate, scoped searches and must be allowed.
 *
 * No operator override exists for this rule (unlike Rules 4/6-attribution)
 * — a root-anchored `find` has no legitimate use in any ForgeDock pipeline.
 *
 * @param {string} command
 * @returns {string|null} Error message to show, or null if allowed.
 */
function checkFindRoot(command) {
  if (!command) return null;
  // Cheap pre-filter to skip tokenization for the common case of a command
  // with no `find` anywhere. Quote characters AND backslashes are stripped
  // first so a degenerate/empty quote pair (`"f"ind`) or a backslash-escape
  // (`f\ind` — real bash for the plain word `find`) glued inside the word
  // itself doesn't break the substring match and cause a false "no find
  // here" short-circuit that skips tokenization entirely (issue #2059,
  // including the backslash-escape variant found in that issue's review).
  if (!/find/i.test(command.replace(/["'\\]/g, ""))) return null;

  const tokens = extractLogicalTokens(command);

  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].toLowerCase() !== "find") continue;

    // The search root is the first token after `find` that isn't a `find`
    // option. `find` options always start with `-` (e.g. -maxdepth, -iname)
    // or are `!` — the root path is always a bare positional token.
    let rootToken = null;
    for (let j = i + 1; j < tokens.length; j++) {
      const val = tokens[j];
      if (val.startsWith("-") || val === "!") continue;
      rootToken = val;
      break;
    }

    if (rootToken && FIND_ROOT_TOKEN_RE.test(rootToken)) {
      return [
        `[ForgeDock] BLOCKED: \`find\` rooted at filesystem root "${rootToken}".`,
        ``,
        `A \`find\` search starting at "${rootToken}" scans every mounted drive on`,
        `Windows and never terminates — it becomes an orphaned, CPU-exhausting`,
        `process once the parent sub-agent exits (issue #2034).`,
        ``,
        `Fix: scope the search to $REPO_PATH or a known path, e.g.:`,
        `  find "$REPO_PATH" -iname "<pattern>"`,
        ``,
        `No override exists for this rule — a root-anchored \`find\` has no`,
        `legitimate use in any ForgeDock pipeline.`,
      ].join("\n");
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// Rule 7: Content-staging temp-path (mktemp) guard (issue #2686)
// ---------------------------------------------------------------------------

function isFixedSystemTempPath(value) {
  if (!value) return false;
  const v = String(value);
  if (COLLISION_SAFE_MARKERS.some((re) => re.test(v))) return false;
  if (SAFE_TEMP_ROOT_RE.test(v)) return false;
  return SYSTEM_TMP_POSIX_RE.test(v) || SYSTEM_TMP_ENV_RE.test(v) || SYSTEM_TMP_WIN_RE.test(v);
}

function tempStagingMessage(path, where) {
  return [
    `[ForgeDock] BLOCKED: fixed temp path "${path}" staged for a gh body (${where}).`,
    ``,
    `Concurrent orchestrated agents share this host's system temp dir. A fixed`,
    `literal path like this is clobbered mid-flight when a second agent writes`,
    `the same path — the wrong body is then posted to the PR/issue (the #2672`,
    `cross-agent content collision; the prose mktemp mandate from forge#2198`,
    `degraded, so this rule makes it deterministic).`,
    ``,
    `Fix: stage the body to a mktemp-created path instead, e.g.:`,
    `  BODY=$(mktemp); printf '%s' "$content" > "$BODY"; gh ... --body-file "$BODY"`,
    ``,
    `Exception: set FORGE_ALLOW_FIXED_TMP=1 in your shell environment BEFORE`,
    `starting Claude Code if you intentionally need a fixed temp path.`,
  ].join("\n");
}

function checkTempPathStaging(command) {
  if (!command) return null;
  if (process.env.FORGE_ALLOW_FIXED_TMP === "1") return null;

  const bare = command.replace(/["'\\]/g, "");
  if (!/\/tmp\/|\$\{?TMPDIR|%TE?MP%/i.test(bare)) return null;

  const tokens = tokenizeCommand(command);
  for (let i = 0; i < tokens.length; i++) {
    const { value: tok } = tokens[i];
    let val = null;
    let where = tok;
    if (CONTENT_STAGING_FLAGS.has(tok) || tok === CONTENT_STAGING_SHORT_FLAG) {
      val = i + 1 < tokens.length ? tokens[i + 1].value : null;
    } else if (!/\s/.test(tok)) {
      for (const flag of CONTENT_STAGING_FLAGS) {
        const eq = `${flag}=`;
        if (tok.startsWith(eq)) { val = tok.slice(eq.length); where = flag; break; }
      }
      if (val === null && tok.startsWith(CONTENT_STAGING_SHORT_FLAG) && tok.length > CONTENT_STAGING_SHORT_FLAG.length) {
        val = tok.slice(CONTENT_STAGING_SHORT_FLAG.length);
        where = CONTENT_STAGING_SHORT_FLAG;
      }
    }
    if (val && isFixedSystemTempPath(val)) return tempStagingMessage(val, where);
  }

  const invokesGh = tokens.some(({ value }) => value === "gh");
  if (invokesGh) {
    for (let i = 0; i < tokens.length; i++) {
      const { value: tok, quoted } = tokens[i];
      if (quoted && /\s/.test(tok)) continue;
      let target = null;
      if (tok === ">" || tok === ">>") {
        target = i + 1 < tokens.length ? tokens[i + 1].value : null;
      } else if (/^>>?[^>&]/.test(tok)) {
        target = tok.replace(/^>>?/, "");
      }
      if (target && isFixedSystemTempPath(target)) return tempStagingMessage(target, "redirect");
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// Rule 9: Main-checkout mutation guard (issue #3650)
// ---------------------------------------------------------------------------

/**
 * Classify one command segment as a main-checkout mutation.
 *
 * The option tables live INSIDE the function: `main()` runs at module top via
 * `await`, before module-level `const`s declared further down are initialised,
 * so a module-level table throws (TDZ) and the hook fails open.
 *
 * @param {string[]} tokens
 * @param {number} [depth] wrapper-unwrap depth (bounded)
 * @returns {{name: string, dir: string|null}|null} offender and the `-C` dir it targets, or null
 */
function mutatingGitCommand(tokens, depth = 0) {
  // Strip grouping/compound prefixes: `(git x)`, `{ git x; }`, `then git x`, `do git x`, `! git x`.
  tokens = tokens.slice();
  for (;;) {
    if (/^[({]+$/.test(tokens[0] || "") || ["then", "do", "else", "elif", "!", "if", "while", "until"].includes(tokens[0])) tokens.shift();
    else if (/^[({]+[^({]/.test(tokens[0] || "")) tokens[0] = tokens[0].replace(/^[({]+/, "");
    else break;
  }
  const valueOpts = new Set(["-c", "--exec-path", "--namespace", "--super-prefix", "--config-env"]);
  let i = 0;
  // Skip leading env assignments (`FOO=1 git ...`) and transparent wrappers.
  for (;;) {
    while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) i++;
    const w = String(tokens[i] || "").replace(/^.*\//, "");
    if (["sudo", "env", "command", "exec", "nice", "nohup", "time", "xargs", "builtin"].includes(w)) {
      i++;
      while (i < tokens.length && (tokens[i].startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]))) i++;
      continue;
    }
    if (["bash", "sh", "zsh", "dash"].includes(w) || w === "eval") {
      if (depth >= 3) return null;
      const k = w === "eval" ? i + 1 : tokens.findIndex((t, n) => n > i && /^-[a-z]*c$/.test(t)) + 1;
      if (k <= i || k >= tokens.length) return null;
      const inner = w === "eval" ? tokens.slice(k).join(" ") : tokens[k];
      // Every hit of the payload, not just the first (#3920): an allowed ref-only segment (`git branch -d other`)
      // must not mask a later mutating one. The caller decides per hit.
      const hits = [];
      for (const seg of extractCommandSegments(inner)) hits.push(...mutatingGitHits(seg, depth + 1));
      return hits.length ? { name: hits[0].name, dir: hits[0].dir, hits } : null;
    }
    break;
  }
  const cmd = String(tokens[i] || "").replace(/^.*\//, "");
  if (cmd === "gh") {
    return tokens[i + 1] === "pr" && tokens[i + 2] === "checkout" ? { name: "gh pr checkout", dir: null } : null;
  }
  if (cmd !== "git") return null;
  i++;
  let dir = null;
  while (i < tokens.length && tokens[i].startsWith("-")) {
    if (tokens[i] === "-C") { dir = dir === null ? (tokens[i + 1] ?? ".") : resolvePath(dir, tokens[i + 1] ?? "."); i += 2; continue; }
    const wt = /^--work-tree(?:=(.*))?$/.exec(tokens[i]);
    if (wt) { const v = wt[1] ?? tokens[i + 1] ?? "."; dir = dir === null ? v : resolvePath(dir, v); i += wt[1] === undefined ? 2 : 1; continue; }
    if (/^--git-dir(?:=.*)?$/.test(tokens[i])) { i += tokens[i].includes("=") ? 1 : 2; continue; } // work tree stays the cwd/-C
    i += valueOpts.has(tokens[i]) ? 2 : 1;
  }
  const sub = tokens[i];
  // Arguments end at a shell comment; options end at `--`.
  let rest = tokens.slice(i + 1);
  const hash = rest.findIndex((t) => t.startsWith("#"));
  if (hash >= 0) rest = rest.slice(0, hash);
  const dd = rest.indexOf("--");
  const opts = dd >= 0 ? rest.slice(0, dd) : rest;
  const hit = (name) => ({ name, dir });
  switch (sub) {
    case "checkout":
      // Creating a new branch is the one sanctioned form (`git checkout -b`).
      return opts.some((t) => t === "-b") ? null : hit("git checkout");
    case "switch":
      return opts.some((t) => t === "-c" || t === "--create") ? null : hit("git switch");
    case "merge": case "pull": case "rebase": case "cherry-pick": case "revert": case "am":
      return hit(`git ${sub}`);
    case "restore": {
      // `restore --staged` only rewrites the index (not the working tree); anything else (or --worktree/-W) does.
      const flag = (long, ch) => opts.some((t) => t === long || (/^-[a-zA-Z]+$/.test(t) && t.includes(ch)));
      return flag("--worktree", "W") || !flag("--staged", "S") ? hit("git restore") : null;
    }
    case "clean":
      return opts.some((t) => t === "-n" || t === "--dry-run") ? null : hit("git clean");
    case "branch": {
      // Ref-only verbs: a hit only when the delete/move/force target is the branch checked out at the
      // target dir (resolved by the caller). `-m <new>` with one positional renames the current branch.
      if (!opts.some((t) => /^(?:-[a-zA-Z]*[fFmMdD][a-zA-Z]*|--force|--move|--delete)$/.test(t))) return null;
      // Positionals after `--` count too (`git branch -m -- renamed` renames the checked-out branch, #3920).
      const pos = [...opts.filter((t) => !t.startsWith("-")), ...(dd >= 0 ? rest.slice(dd + 1) : [])];
      if (!pos.length) return null;
      const moves = opts.some((t) => t === "--move" || /^-[a-zA-Z]*[mM][a-zA-Z]*$/.test(t));
      const deletes = opts.some((t) => t === "--delete" || /^-[a-zA-Z]*[dD][a-zA-Z]*$/.test(t));
      const branches = moves && !deletes ? (pos.length === 1 ? ["@current"] : [pos[0]]) : deletes ? pos : [pos[0]];
      return { name: "git branch", dir, branches };
    }
    case "reset":
      return opts.some((t) => t === "--hard" || t === "--merge" || t === "--keep") ? hit("git reset") : null;
    case "stash": {
      const action = opts.find((t) => !t.startsWith("-"));
      return action === "list" || action === "show" ? null : hit("git stash");
    }
    default:
      return null;
  }
}

/**
 * All main-checkout mutation hits in one command segment, flattening `bash -c` / `eval` payloads (#3920).
 * @param {string[]} tokens
 * @param {number} [depth]
 * @returns {Array<{name: string, dir: string|null, branches?: string[]}>}
 */
function mutatingGitHits(tokens, depth = 0) {
  const h = mutatingGitCommand(tokens, depth);
  if (!h) return [];
  return h.hits ? h.hits : [h];
}

/**
 * Is `cwd` the main (non-linked-worktree) checkout of a git repo?
 * Fails closed-to-allow: any error or non-git dir returns false.
 * @param {string} cwd
 * @returns {boolean}
 */
function isMainCheckout(cwd) {
  try {
    const r = spawnSync(
      "git",
      ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"],
      { cwd, encoding: "utf-8", timeout: 5000 },
    );
    if (r.status !== 0) return false;
    const [gitDir, commonDir] = String(r.stdout).trim().split(/\r?\n/);
    if (!gitDir || !commonDir) return false;
    return resolvePath(cwd, gitDir) === resolvePath(cwd, commonDir);
  } catch {
    return false;
  }
}

/**
 * Rule 9: deny mutating git/gh commands aimed at the main checkout.
 * @param {string} command
 * @returns {string|null} stderr message when denied, else null
 */
function checkMainCheckoutMutation(command) {
  if (process.env.FORGE_ALLOW_MAIN_CHECKOUT_GIT === "1") return null;
  if (!/\b(?:git|gh)\b/.test(command)) return null;
  try {
    let baseDir = process.cwd();
    // Decide per segment: an allowed ref-only verb (`git branch -d other`) must not mask a later mutating segment.
    for (const tokens of extractCommandSegments(command)) {
      const head = tokens.slice();
      while (head.length && (/^[({]+$/.test(head[0]) || ["then", "do", "else", "!"].includes(head[0]))) head.shift();
      if (head.length && /^[({]+[^({]/.test(head[0])) head[0] = head[0].replace(/^[({]+/, "");
      if (head[0] === "cd" || head[0] === "pushd") {
        // Follow a literal target; a variable/substitution/`-` makes later segments' cwd indeterminate: allow those.
        const t = head[1];
        if (!t || /[$`~]/.test(t) || t === "-") break;
        baseDir = resolvePath(baseDir, t);
        continue;
      }
      for (const hit of mutatingGitHits(tokens)) {
      const targetDir = hit.dir === null ? baseDir : resolvePath(baseDir, hit.dir);
      // #5333: refs/stash is shared by every worktree of the repo; a lane builder (FORGE_LANE_WORKTREE, set by the engine) must not touch it.
      if (hit.name === "git stash" && process.env.FORGE_LANE_WORKTREE === "1") {
        return (
          "BLOCKED: `git stash` in a lane worktree: the stash stack is shared by every lane of this repo, so a pop can apply another lane's files.\n" +
          "Use a WIP commit instead (`git add -A && git commit -m wip`); `git stash list` and `git stash show` stay allowed.\n"
        );
      }
      if (!isMainCheckout(targetDir)) continue;
      if (hit.branches) {
        // Ref-only verb: only the checked-out branch matters; unresolvable (detached HEAD, error) = allow.
        const cur = spawnSync("git", ["-C", targetDir, "branch", "--show-current"], { encoding: "utf-8", timeout: 5000 });
        const current = cur.status === 0 ? String(cur.stdout).trim() : "";
        if (!current || !hit.branches.some((b) => b === "@current" || b === current)) continue;
      }
      // Hook is global: only protect ForgeDock-managed main checkouts (issue #1591 scoping), never unrelated repos.
      if (!existsSync(join(targetDir, "forge.yaml")) && !existsSync(join(targetDir, ".forgedock"))) continue;
      return (
        `BLOCKED: \`${hit.name}\` would mutate the main checkout (${targetDir}).\n` +
        "The main checkout is shared with the operator and other agents. Work in a git worktree " +
        "(`git worktree list`, `git worktree add`) and use `git -C <worktree> ...`, or read code with " +
        "`git show <sha>:<path>`, `gh pr diff`, or `gh api`.\n" +
        "Operator override: set FORGE_ALLOW_MAIN_CHECKOUT_GIT=1 in the shell before starting Claude Code " +
        "(set FORGE_ENFORCE_MAIN_CHECKOUT_GIT=0 to make this advisory only).\n"
      );
      }
    }
    return null;
  } catch {
    return null; // fail open
  }
}

// ---------------------------------------------------------------------------
// Rule 8: Dangerous `rm` target guard (issue #2856)
//
// See the Rule 8 constants block above for why this is Rule 8 and not Rule 7.
// ---------------------------------------------------------------------------

/**
 * Strip heredoc BODIES from a command, returning only the lines that are
 * really command text.
 *
 * A heredoc body is data, not shell syntax — the pipeline routinely pipes
 * issue bodies, PR comments, and review findings to `gh` through one. Because
 * `rm` appears in prose far more often than `find` ever did, scanning those
 * bodies would deny the pipeline's own reporting, including any comment that
 * documents this rule. The line AFTER the heredoc terminator is retained,
 * which is precisely the stall shape reported in #2843: a `gh` comment
 * followed by a cleanup `rm` of a root-level path.
 *
 * @param {string} command
 * @returns {string[]} Command lines with heredoc bodies and terminators removed.
 */
function stripHeredocBodies(command) {
  const lines = command.split(/\r?\n/);
  const kept = [];
  let heredoc = null;

  for (const line of lines) {
    if (heredoc !== null) {
      // Bash requires terminators at column 0 for <<, or after tabs only for <<-.
      const terminator = heredoc.stripTabs ? line.replace(/^\t*/, "") : line;
      if (terminator === heredoc.delimiter) heredoc = null;
      continue;
    }
    kept.push(line);
    const opened = HEREDOC_OPEN_RE.exec(line);
    if (opened) {
      heredoc = {
        delimiter: opened[2] || opened[3] || opened[4],
        stripTabs: opened[1] === "<<-",
      };
    }
  }

  return kept;
}

/**
 * Split a command into per-segment token arrays, preserving both the segment
 * boundaries and any `$` inside tokens.
 *
 * This is a deliberate sibling of `extractLogicalTokens()` rather than a reuse
 * of it, because that function is wrong for this rule in two independent ways:
 *
 *  1. It splits on `$` (via `SHELL_METACHAR_SPLIT_RE`), so `$SOMEDIR/*` would
 *     arrive as `SOMEDIR/*` and the possibly-empty-variable branch could never
 *     see that a variable was involved at all. Rule 5 never cared, because
 *     `find` roots are literal paths.
 *  2. It flattens the entire command into one token stream, discarding the
 *     segment boundaries that command-position anchoring depends on. Without
 *     them there is no way to tell `rm -f /x` (first token of a segment) from
 *     `git rm --cached x` or `docker rm -f c` (second token).
 *
 * Segmentation is done at three levels so a command name glued to a separator
 * with no whitespace is still recovered (the metacharacter-adjacency bypass of
 * issue #2034, review findings SEC-1/SEC-2): newlines, then `;`/`&`/`|`/
 * backticks, and command-substitution openers inside unquoted tokens. Bare
 * parentheses are valid path characters, so they must remain part of an
 * operand rather than creating a bogus command segment.
 *
 * Inert quoted tokens (see `isInertQuotedToken()`) are passed through unsplit
 * and kept in place, so `rm -f "/tmp/quoted path.txt"` still resolves a target
 * while `--search "dangerous rm / permission prompt"` stays a single opaque
 * argument that can never be read as a command.
 *
 * @param {string} command
 * @returns {string[][]} One token array per shell segment, in order.
 */
function extractCommandSegments(command) {
  const segments = [];
  let current = [];

  const flush = () => {
    if (current.length > 0) segments.push(current);
    current = [];
  };

  for (const line of stripHeredocBodies(command)) {
    // Each physical line starts a new command segment.
    flush();

    for (const token of tokenizeCommand(line)) {
      if (isInertQuotedToken(token)) {
        current.push(token.value);
        continue;
      }

      const pieces = token.value.split(RM_SEGMENT_SPLIT_RE);
      for (let i = 0; i < pieces.length; i++) {
        // Anything after the first piece followed a separator, so it begins a
        // new segment (`cd /foo&&rm -f /bar.txt`, `$(rm -rf /)`).
        if (i > 0) flush();
        // A trailing `$` is the remains of a command-substitution opener
        // (`$(rm ...` splits to `$` + `rm`). Strip it so the command name is
        // recovered in command position. A LEADING `$` is preserved — that is
        // the variable branch's whole signal.
        const piece = pieces[i].replace(/\$+$/, "");
        if (piece.length > 0) current.push(piece);
      }
    }
  }

  flush();
  return segments;
}

/**
 * Whether `name` is assigned somewhere in the command string, as a shell
 * variable assignment in command or prefix position (`NAME=`, `export NAME=`).
 *
 * Used to keep the possibly-empty-variable branch narrow. `rm -rf $SOMEDIR/*`
 * with `SOMEDIR` never assigned expands to a root-level wipe; the same shape
 * with `D=/tmp/x` earlier in the command is ordinary, correct cleanup and must
 * be allowed. When in doubt this rule ALLOWS: a missed deny surfaces as a
 * visible approval prompt the operator can act on, whereas a false deny breaks
 * the agent's own cleanup silently.
 *
 * @param {string} command
 * @param {string} name
 * @returns {boolean}
 */
function isVariableAssignedInCommand(command, name) {
  return RM_EXTERNALLY_ASSIGNED_VARIABLES.has(name)
    || new RegExp(`(?:^|[\\s;&|(])${name}=`).test(command);
}

/**
 * Resolve the `rm`/`rmdir` operands in a single command segment, or null if
 * the segment is not an `rm` invocation in COMMAND POSITION.
 *
 * Command-position anchoring is mandatory, not an optimization. Matching `rm`
 * anywhere in the command is what produced the reporter's own false positive —
 * a legitimate `gh issue list --search "dangerous rm / permission prompt"` was
 * denied because a token after `rm` happened to be `/`. It is also the only
 * thing separating this rule from `git rm --cached` and `docker rm -f`.
 *
 * Leading environment assignments (`TMPDIR=/x rm ...`) and privilege/prefix
 * wrappers (`sudo`, `doas`, `env`) are stripped first, including `sudo` flags
 * and the values of the `sudo` short flags that take one.
 *
 * Flag handling covers space-separated, clustered, and long forms uniformly
 * (`-f`, `-rf`, `-r -f`, `--force`), and honours the `--` end-of-options
 * marker. Assuming flags are space-separated is what required the follow-up
 * fix `0109b53f` on #2686's detector.
 *
 * ALL positional operands are returned, not just the first: every operand of
 * `rm` is a deletion target, so `rm -f /tmp/a.txt /probe.txt` must be caught
 * on its second operand.
 *
 * @param {string[]} segment
 * @returns {string[]|null} Positional targets, or null if not an `rm` command.
 */
function resolveRmTargets(segment) {
  let i = 0;

  // Strip leading `NAME=value` assignments and prefix wrappers, in any order
  // (`TMPDIR=/x sudo rm ...`, `sudo TMPDIR=/x rm ...`).
  for (;;) {
    const token = segment[i];
    if (token === undefined) return null;

    if (ENV_ASSIGNMENT_TOKEN_RE.test(token)) { i++; continue; }

    if (RM_COMMAND_PREFIXES.has(token.toLowerCase())) {
      i++;
      // Consume the wrapper's own flags, and the value of any short flag that
      // takes one, so `sudo -u root rm ...` still anchors on `rm`.
      while (segment[i] !== undefined && segment[i].startsWith("-")) {
        const flag = segment[i];
        i++;
        if (SUDO_VALUE_FLAGS.has(flag) && segment[i] !== undefined) i++;
      }
      continue;
    }

    break;
  }

  // Command-position anchor. Case-insensitive on the command NAME only
  // (Windows resolves `RM` to the same binary), never on the path operands —
  // POSIX paths are case-sensitive. This mirrors Rule 5's split exactly.
  const name = segment[i];
  if (name === undefined || !RM_COMMAND_NAMES.has(name.toLowerCase())) return null;
  i++;

  const targets = [];
  let optionsEnded = false;
  for (; i < segment.length; i++) {
    const token = segment[i];
    if (!optionsEnded) {
      if (token === "--") { optionsEnded = true; continue; }
      // Covers `-f`, `-rf` (clustered), and `--force` (long) uniformly.
      if (token.startsWith("-") && token.length > 1) continue;
    }
    targets.push(token);
  }

  return targets;
}

/**
 * Check whether a Bash command deletes a target whose SHAPE trips Claude
 * Code's built-in "Dangerous rm operation" gate.
 *
 * That gate sits ABOVE the permission layer: a `Bash(rm:*)` allow rule,
 * `--dangerously-skip-permissions`, and a hook returning
 * `permissionDecision: "allow"` all fail to clear it. A hook DENY does clear
 * it, because the agent never reaches the built-in check. That asymmetry is
 * the entire reason this rule exists. In an unattended run — headless, cron,
 * or an orchestrated sub-agent — the gate renders a prompt nobody can answer
 * and the run hangs indefinitely rather than failing. Denying early is
 * strictly better: identical outcome for a genuinely dangerous command, but a
 * recoverable, self-describing error instead of a silent overnight stall.
 *
 * In practice the trigger is almost never a real attempt to delete the root —
 * it is a missing slash, `/probe.txt` written where `/tmp/probe.txt` was
 * meant. Guidance-only mitigations were attempted twice (#2198, then #2843)
 * and both failed, because guidance cannot bind a probabilistic
 * path-construction slip. Hence a mechanical guard (#2856).
 *
 * Like Rule 5, this rule is checked BEFORE the `isForgeDockManagedCwd()` gate
 * and has NO operator override.
 *
 * @param {string} command
 * @returns {string|null} Error message to show, or null if allowed.
 */
function checkRmDangerousTarget(command) {
  if (!command) return null;

  // Cheap pre-filter, mirroring checkFindRoot(): skip tokenization entirely
  // for the overwhelming majority of commands that mention no deletion at
  // all. Quotes and backslashes are stripped first so an empty quote pair
  // (`"r"m`) or a backslash-escape (`r\m` — real bash for the plain word)
  // cannot cause a false "nothing here" short-circuit (issue #2059).
  if (!/rm/i.test(command.replace(/["'\\]/g, ""))) return null;

  for (const segment of extractCommandSegments(command)) {
    const targets = resolveRmTargets(segment);
    if (!targets) continue;

    for (const target of targets) {
      const variable = RM_VARIABLE_ROOT_TARGET_RE.exec(target);
      if (variable && !isVariableAssignedInCommand(command, variable[1])) {
        return rmDenyMessage(
          target,
          `"$${variable[1]}" is never assigned in this command, so if it is unset the`,
          `target expands to a root-level path and deletes the wrong tree.`,
        );
      }

      if (RM_DANGEROUS_TARGET_RE.test(target)) {
        return rmDenyMessage(
          target,
          `"${target}" is at most one path segment below the filesystem root (or is`,
          `the working directory / its parent).`,
        );
      }
    }
  }

  return null;
}

/**
 * Build the Rule 8 deny message.
 *
 * The message is part of the rule's contract, not prose. Its whole value is
 * that an unattended run self-heals in one turn instead of stalling, so it
 * MUST name the concrete rewrite (`mktemp` / a `/tmp/<name>` path) and MUST
 * tell the agent not to escalate to a human — there is no human to escalate to
 * in the runs this rule protects. A message that only refuses reproduces the
 * original stall with extra steps.
 *
 * @param {string} target
 * @param {...string} reason Lines explaining why this specific target matched.
 * @returns {string}
 */
function rmDenyMessage(target, ...reason) {
  return [
    `[ForgeDock] BLOCKED: dangerous \`rm\` target "${target}".`,
    ``,
    ...reason,
    ``,
    `Claude Code enforces this shape above the permission layer, so no allow`,
    `rule or bypass flag clears it — it renders an approval prompt that an`,
    `unattended run can never answer, and the run hangs indefinitely. This`,
    `hook denies it instead, so you get a recoverable error (issue #2856).`,
    ``,
    `Fix: put the file at least two segments deep. If this was meant to be a`,
    `temp file, the path is almost certainly missing a slash — use "/tmp/<name>"`,
    `(or better, a path created by mktemp) instead of "${target}".`,
    `Then re-run the command. Do not ask the user to approve this.`,
    ``,
    `No override exists for this rule.`,
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Rule 6: Attribution guard
// ---------------------------------------------------------------------------

/**
 * Check whether a commit/PR/issue command carries Claude Code default
 * attribution. Blocks it so ForgeDock-branded pipeline output never inherits
 * the assistant-tool signature.
 *
 * Override: FORGE_ALLOW_AI_ATTRIBUTION=1 in the operator's shell environment
 * (read at hook startup, not from the tool payload — agents cannot set it via
 * a Bash tool call in the same session).
 *
 * @param {string} command
 * @returns {string|null} Error message to show, or null if allowed.
 */
function checkAttribution(command) {
  // Operator override.
  if (process.env.FORGE_ALLOW_AI_ATTRIBUTION === "1") return null;

  // Only scan commands that persist a message/body to history.
  if (!ATTRIBUTION_SCOPED_COMMANDS.some((re) => re.test(command))) return null;

  const hit = AI_ATTRIBUTION_MARKERS.find((re) => re.test(command));
  if (!hit) return null;

  return [
    `[ForgeDock] BLOCKED: Claude Code default attribution in a commit/PR/issue.`,
    ``,
    `The command carries the assistant-tool attribution ("🤖 Generated with`,
    `Claude Code" / "Co-Authored-By: Claude" / noreply@anthropic.com). Pipeline`,
    `output is ForgeDock-branded — this must never land in the repo's public`,
    `commit, PR, or issue history.`,
    ``,
    `Fix: remove the attribution line/trailer. If you want a brand footer, use`,
    `the ForgeDock signature instead:`,
    `  ${FORGEDOCK_SIGNATURE}`,
    ``,
    `Exception: set FORGE_ALLOW_AI_ATTRIBUTION=1 in your shell environment BEFORE`,
    `starting Claude Code if you intentionally need the assistant attribution.`,
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Git helpers
// ---------------------------------------------------------------------------

/**
 * Return the current git branch name, or null on any failure.
 * Used to detect the staging → main deploy path.
 */
function currentGitBranch() {
  try {
    const { execFileSync: exec } = _require("child_process");
    return exec("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      encoding: "utf-8",
      stdio: ["pipe", "pipe", "pipe"],
      timeout: 5000,
    }).trim() || null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * @typedef {Object} CommandToken
 * @property {string} value    The token text, with surrounding quotes removed.
 * @property {boolean} quoted  True if ANY character of this token originated
 *                             inside single or double quotes.
 */

/**
 * Split a shell command string into argv-like tokens, honoring single and
 * double quotes so that quoted argument values (e.g. `--title "..."`) are
 * never split apart or scanned as separate tokens.
 *
 * Each token carries a `quoted` flag recording whether any of its characters
 * came from inside quotes. This flag is retained for diagnostics, but
 * `extractFlag` does NOT use it to decide whether a token can be a flag —
 * see the note on `extractFlag` (issue #1591) for why "was any character
 * quoted" is the wrong discriminator.
 *
 * This is intentionally NOT a full POSIX shell parser — it doesn't handle
 * `$()`, backticks, or command chaining. It DOES handle backslash-escapes
 * outside quotes (`\X` collapses to the literal character `X`, matching real
 * bash semantics) — added for issue #2059 to close a `find`-guard bypass
 * where `f\ind` tokenized with a literal backslash byte and never
 * exact-matched `"find"`. It only needs to be accurate enough to distinguish
 * "a flag in argument position" from "flag-shaped text embedded inside a
 * different argument's value", which is all `extractFlag` needs (issue
 * #1519), and to recover `find` as its own token regardless of escaping.
 *
 * @param {string} command
 * @returns {CommandToken[]}
 */
function tokenizeCommand(command) {
  const tokens = [];
  let current = "";
  let quoted = false;
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];

    if (inSingle) {
      if (ch === "'") inSingle = false;
      else current += ch;
      continue;
    }

    if (inDouble) {
      if (ch === '"') inDouble = false;
      else current += ch;
      continue;
    }

    // Backslash-escape (outside quotes only — matches real bash semantics for
    // `\X` when not already inside single/double quotes). A backslash strips
    // the special meaning of the following character and the pair collapses
    // to that character literally: `f\ind` is the plain word `find` to a real
    // shell. Without this, `extractLogicalTokens()`'s exact-match check
    // against `"find"` never fires because the token still contains a literal
    // backslash byte (issue #2059 review finding — CONFIRMED HIGH). If the
    // escaped character is whitespace, treat the token as `quoted` (glued
    // words), mirroring the embedded-whitespace decoy-protection discriminator
    // used elsewhere in this file for real quoting (issues #1519, #1591).
    if (ch === "\\" && i + 1 < command.length) {
      const next = command[i + 1];
      current += next;
      if (/\s/.test(next)) quoted = true;
      i++; // consume the escaped character; the for-loop's own increment moves past it
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      quoted = true;
      continue;
    }

    if (ch === '"') {
      inDouble = true;
      quoted = true;
      continue;
    }

    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push({ value: current, quoted });
      }
      current = "";
      quoted = false;
      continue;
    }

    current += ch;
  }

  if (current.length > 0) tokens.push({ value: current, quoted });
  return tokens;
}

/**
 * Extract the value of a CLI flag from a command string.
 * Handles `--flag value`, `--flag=value`, and — for single-dash, single-letter
 * short flags only (e.g. `-B`, `-R`) — the attached form `-Bvalue`.
 *
 * Tokenizes the command first (see `tokenizeCommand`) and matches the flag
 * against actual argv tokens — NOT against substrings anywhere in the raw
 * command string. This prevents flag-shaped text inside a quoted argument
 * value (e.g. `--title "Fix -B main thread bug"`) from being misread as a
 * real flag (issue #1519).
 *
 * The attached form is valid getopt-style syntax that real CLIs (including
 * `gh`) accept for single-dash short flags — e.g. `gh pr create -Bmain` is
 * equivalent to `gh pr create -B main`. Without this branch, a forbidden PR
 * base written as `-Bmain` would produce no match and bypass the hard block
 * (issue #1550). The attached-form check is scoped to 2-character single-dash
 * flags so long flags (`--base`) are never affected.
 *
 * DECOY RULE: the equals form (`-B=value`/`--base=value`) and the attached
 * form (`-Bvalue`) are skipped on any token that contains EMBEDDED
 * WHITESPACE — not on any token that was merely quoted.
 *
 * A shell token can only contain whitespace if quoting was used to glue
 * multiple words into a single argument (e.g. `--title "-Bstaging is
 * fine"` — the value is a whole sentence, not a flag). That is the actual
 * signature of the issue #1519 decoy: flag-shaped text embedded inside an
 * unrelated multi-word `--title`/`--body` value. Skipping on embedded
 * whitespace preserves that protection.
 *
 * A single-word token being quoted, on the other hand, changes nothing about
 * the resulting argv entry — `"-Bmain"`, `'-Bmain'`, and `-Bmain` are all
 * identical once the shell hands the argument to `gh`, as are `--base="main"`
 * and `--base=main`. Treating "was quoted at all" as reason enough to skip
 * (the previous behaviour) let these single-word quoted forms sail through
 * untouched — a real, commonly-written bypass (issue #1591), not a decoy.
 * So quoting alone must never exempt a token from these checks; only
 * embedded whitespace does. The exact form (`token === flag`) stays
 * quote-insensitive as before: a fully-quoted `"-B"` in flag position is
 * unambiguously the flag, and its value is the next token regardless of
 * quoting.
 *
 * @param {string} command
 * @param {string} flag  e.g. "--base" or "-B"
 * @returns {string|null}
 */
function extractFlag(command, flag) {
  const tokens = tokenizeCommand(command);
  const eqPrefix = `${flag}=`;
  const isShortFlag = flag.length === 2 && flag[0] === "-" && flag[1] !== "-";

  for (let i = 0; i < tokens.length; i++) {
    const { value: token } = tokens[i];

    // --flag value form (value is the next token). Quote-insensitive: an exact
    // token match is unambiguous even when the flag itself was quoted.
    if (token === flag) {
      return i + 1 < tokens.length ? tokens[i + 1].value : null;
    }

    // Prefix-based forms below must not fire on a token that required
    // quoting to glue multiple words into one argument — that shape is the
    // real #1519 decoy signature (e.g. a --title value that happens to
    // start with flag-looking text). A token can only contain whitespace if
    // it came from inside quotes, so embedded whitespace — not quoting
    // itself — is the correct discriminator (issue #1591).
    if (/\s/.test(token)) continue;

    // --flag=value form (also covers the equals form of a short flag, e.g. -B=value)
    if (token.startsWith(eqPrefix)) {
      return token.slice(eqPrefix.length);
    }

    // -Bvalue attached form (single-dash short flags only, e.g. -Bmain)
    if (isShortFlag && token.startsWith(flag) && token.length > flag.length) {
      return token.slice(flag.length);
    }
  }

  return null;
}

function isTerminalLabel(label) {
  const successors = LABEL_TRANSITIONS[label];
  return successors !== undefined && successors.length === 0;
}

// ---------------------------------------------------------------------------
// stdin reader
// ---------------------------------------------------------------------------

async function readStdin() {
  return new Promise((resolve) => {
    let buf = "";
    process.stdin.setEncoding("utf-8");
    process.stdin.on("data", (chunk) => { buf += chunk; });
    process.stdin.on("end", () => resolve(buf));
    process.stdin.on("error", () => resolve(""));
    setTimeout(() => resolve(buf), 1000);
  });
}
