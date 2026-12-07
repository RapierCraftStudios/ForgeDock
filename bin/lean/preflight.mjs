// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * forge#4328: freeze-time preflight of a contract's validate commands. Pure: derives the host tools a command needs
 * (each segment's bare executable, Python modules a bare python imports via -c/-m, Node packages `node -e` code imports)
 * and a read-only bash probe for each. The engine runs the probes (lean.mjs) before the implement session, so a validate
 * command the host cannot run is corrected in the plan instead of found after the build (#4323 env.tool_missing).
 * #4393: text alone misses wrapped interpreters (`uv run python -m x`) and transitive imports, so `runPreflight` also runs
 * each command once on the base worktree and classifies its output (`runProbeMiss`); `unsetEnvVars` flags `$NAME`s the lane
 * env leaves empty (#4325).
 */
import { builtinModules } from "node:module";
import { existsSync } from "node:fs";
import { join, dirname, delimiter, posix } from "node:path";
import { missingTool } from "./conformance.mjs";
import { hostPoetryConfigProblem } from "./hostconfig.mjs";

export const PREFLIGHT_CAP = 20;
const KIND_NAME = { command: "command", "python-module": "Python module", "node-module": "Node package", path: "path", "env-var": "env var" };
const PY_RE = /^python(\d+(\.\d+)?)?$/;
const PY_ARG_FLAGS = new Set(["-W", "-X", "-Q"]);
const sq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

/** Quote-aware split of a bash command into segments (on &&, ||, |, ;, newline) of unquoted words; `$(...)` stays one word. */
export function shellSegments(command) {
  const segs = [];
  let words = [], word = "", has = false, q = null, depth = 0;
  const endWord = () => { if (has) words.push(word); word = ""; has = false; };
  const endSeg = () => { endWord(); if (words.length) segs.push(words); words = []; };
  const s = String(command ?? "");
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q === "'") { if (ch === "'") q = null; else word += ch; continue; }
    if (ch === "\\" && i + 1 < s.length) { word += s[++i]; has = true; continue; }
    if (q === '"') { if (ch === '"') q = null; else word += ch; continue; }
    if (depth) { word += ch; if (ch === "(") depth++; else if (ch === ")") depth--; continue; }
    if (ch === "'" || ch === '"') { q = ch; has = true; continue; }
    if (ch === "$" && s[i + 1] === "(") { word += "$("; i++; depth = 1; has = true; continue; }
    if (ch === " " || ch === "\t") { endWord(); continue; }
    if (ch === "\n" || ch === ";" || ch === "|" || ch === "&") { if (ch === "&" && s[i + 1] !== "&") { endWord(); continue; } endSeg(); if (s[i + 1] === ch) i++; continue; }
    if ((ch === "(" || ch === ")" || ch === "{" || ch === "}") && !has) continue;
    word += ch; has = true;
  }
  endSeg();
  return segs;
}

/** Top-level module names a Python `-c` program imports (absolute imports only). */
export function pythonImports(code) {
  const out = [];
  for (const line of String(code ?? "").split(/[;\n]/)) {
    const imp = /^\s*import\s+(.+)$/.exec(line), from = /^\s*from\s+([\w.]+)\s+import\b/.exec(line);
    if (imp) for (const part of imp[1].split(",")) { const m = /^\s*([A-Za-z_]\w*)/.exec(part); if (m) out.push(m[1]); }
    else if (from && !from[1].startsWith(".")) out.push(from[1].split(".")[0]);
  }
  for (const m of String(code ?? "").matchAll(/(?:__import__|import_module)\(\s*['"]([A-Za-z_][\w.]*)['"]/g)) out.push(m[1].split(".")[0]);
  return [...new Set(out)].filter((x) => x !== "__future__");
}

/** Package names (bare specifiers, cut to the package) a `node -e` program imports; builtins, node:, relative and absolute are not packages. */
export function nodeImports(code) {
  const specs = [], c = String(code ?? "");
  for (const re of [/\brequire\(\s*['"]([^'"]+)['"]\s*\)/g, /\bimport\s*\(\s*['"]([^'"]+)['"]/g, /\bfrom\s*['"]([^'"]+)['"]/g, /(?:^|[;\n])\s*import\s*['"]([^'"]+)['"]/g]) for (const m of c.matchAll(re)) specs.push(m[1]);
  const out = [];
  for (const spec of specs) {
    if (/^(\.|\/|node:|file:|data:)/.test(spec)) continue;
    const parts = spec.split("/"), pkg = spec.startsWith("@") ? (parts.length > 1 ? parts.slice(0, 2).join("/") : null) : parts[0];
    if (pkg && !builtinModules.includes(pkg)) out.push(pkg);
  }
  return [...new Set(out)];
}

const PY_PROBE = "import importlib.util,sys;sys.exit(0 if importlib.util.find_spec(sys.argv[1]) else 3)";
const NODE_PROBE = "const m=require('module'),p=require('path'),f=require('fs'),n=process.argv[1];if(m.builtinModules.includes(n))process.exit(0);for(let d=process.cwd();;){if(f.existsSync(p.join(d,'node_modules',n,'package.json')))process.exit(0);const u=p.dirname(d);if(u===d)process.exit(3);d=u}";

/** The program text and modules of one python/node segment's arguments. */
function moduleNeeds(exe, args) {
  if (PY_RE.test(exe)) {
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === "-c") return pythonImports(args[i + 1]);
      if (a.startsWith("-c") && a.length > 2) return pythonImports(a.slice(2));
      if (a === "-m") return args[i + 1] ? [args[i + 1].split(".")[0]] : [];
      if (a.startsWith("-m") && a.length > 2) return [a.slice(2).split(".")[0]];
      if (PY_ARG_FLAGS.has(a)) { i++; continue; }
      if (!a.startsWith("-")) return [];
    }
    return [];
  }
  if (exe === "node") {
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (["-e", "--eval", "-p", "--print"].includes(a)) return nodeImports(args[i + 1]);
      const eq = /^--(?:eval|print)=(.*)$/s.exec(a);
      if (eq) return nodeImports(eq[1]);
      if (!a.startsWith("-")) return [];
    }
  }
  return [];
}

/**
 * The probes for `contract.validate[]`: {probes: [{ids, tool, kind, interp, needs, probe}], dropped}. `needs` is the command
 * probe (tool) a module probe depends on: skip the module probe when its interpreter is missing. A name `repoHas(name)` holds
 * or a deliverable's change text names (the change adds it) is not probed; nor is a tool `provided(name)` (the image manifest, #6037); paths and `$...` words are never probed.
 */
/** #5020: the contract's runnable commands: each validate entry plus the repro_test, which fails the same ways. */
export function contractCommands(contract) {
  const out = (Array.isArray(contract?.validate) ? contract.validate : []).filter((v) => v?.id && typeof v.command === "string");
  const t = contract?.repro_test;
  return t && typeof t === "object" && typeof t.command === "string" && t.command.trim() ? [...out, { id: "repro_test", command: t.command }] : out;
}
export function preflightProbes(contract, { repoHas = () => false, provided = () => false, cap = PREFLIGHT_CAP } = {}) {
  const changes = (Array.isArray(contract?.deliverables) ? contract.deliverables : []).map((d) => String(d?.change ?? "")).join("\n");
  const named = (name) => new RegExp(`(^|[^\\w@/.-])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w/-])`).test(changes);
  const skip = (name) => !name || provided(name) || name.includes("/") && !name.startsWith("@") || name.startsWith("$") || repoHas(name) || named(name);
  const byKey = new Map();
  const add = (id, kind, tool, interp = null) => {
    const key = `${kind}|${tool}|${interp ?? ""}`;
    const p = byKey.get(key);
    if (p) { if (!p.ids.includes(id)) p.ids.push(id); return; }
    const probe = kind === "command" ? `command -v -- ${sq(tool)} >/dev/null 2>&1`
      : kind === "python-module" ? `${sq(interp)} -c ${sq(PY_PROBE)} ${sq(tool)} >/dev/null 2>&1`
      : `node -e ${sq(NODE_PROBE)} ${sq(tool)} >/dev/null 2>&1`;
    byKey.set(key, { ids: [id], tool, kind, interp, needs: kind === "command" ? null : interp, probe });
  };
  for (const v of contractCommands(contract)) {
    for (const seg of shellSegments(v.command)) {
      let i = 0;
      while (i < seg.length && (/^[A-Za-z_]\w*=/.test(seg[i]) || ["!", "time", "exec", "command", "env"].includes(seg[i]))) i++;
      const exe = seg[i];
      if (!exe || exe.includes("/") || exe.startsWith("$") || exe.startsWith("-")) continue;
      if (!skip(exe)) add(v.id, "command", exe);
      const kind = exe === "node" ? "node-module" : "python-module";
      for (const mod of moduleNeeds(exe, seg.slice(i + 1))) if (!skip(mod)) add(v.id, kind, mod, exe);
    }
  }
  const all = [...byKey.values()];
  return { probes: all.slice(0, cap), dropped: Math.max(0, all.length - cap) };
}

/**
 * #4857: validate commands that touch a path under a configured forge.yaml `verification.test_runners` prefix
 * ({"services/worker": "poetry -C services/worker run"}) without using that runner, one problem per validate id. Pure.
 */
export function testRunnerProblems(contract, runners) {
  const entries = Object.entries(runners && typeof runners === "object" ? runners : {}).filter(([k, v]) => k && typeof v === "string" && v.trim());
  const out = [];
  for (const v of Array.isArray(contract?.validate) ? contract.validate : []) {
    if (!v?.id || typeof v.command !== "string") continue;
    const cmd = v.command.replace(/\s+/g, " ");
    for (const [prefix, runner] of entries) {
      const p = prefix.replace(/^\.?\/+|\/+$/g, "");
      if (new RegExp(`(^|[\\s=:'"])(\\./)?${p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/`).test(cmd) && !cmd.includes(runner.trim().replace(/\s+/g, " "))) {
        out.push(`${v.id}: touches ${p}/ but does not run through that path's configured test runner (forge.yaml verification.test_runners: \`${runner.trim()}\`); use it, with paths relative to its cwd`);
        break;
      }
    }
  }
  return out;
}

/**
 * #5749: validate/repro commands that cannot run in a lane sandbox whatever is installed: a host-only wrapper or path
 * (`legion-run`, `ssh <host>`, `/home/<user>/...`) or an unbounded CPU busy loop (`while :`/`while true` with no sleep or
 * read, `yes > /dev/null`, `seq $(nproc)` fan-out). One problem per command id. Pure.
 */
export function hostOnlyProblems(contract) {
  const out = [];
  for (const v of contractCommands(contract)) {
    const cmd = v.command, why = [];
    const exes = shellSegments(cmd).map((seg) => { let i = 0; while (i < seg.length && (/^[A-Za-z_]\w*=/.test(seg[i]) || ["!", "time", "exec", "command", "env"].includes(seg[i]))) i++; return seg[i]; });
    if (cmd.split(/[\s'"`(;&|]+/).includes("legion-run") || exes.includes("legion-run")) why.push("the host-only wrapper `legion-run`");
    if (exes.includes("ssh")) why.push("`ssh <host>`");
    if (/(^|[\s='"`:(])\/home\/[\w.-]+\//.test(cmd)) why.push("an absolute `/home/<user>/` path");
    if (/\bwhile\s+(:|true)\s*;\s*do\s*(:\s*;\s*)?done\b/.test(cmd) || /\byes\b[^|;&]*>\s*\/dev\/null/.test(cmd) || /\bseq\s+\$\(\s*nproc\s*\)/.test(cmd)) why.push("an unbounded CPU busy loop");
    if (why.length) out.push(`${v.id}: uses ${why.join(" and ")}, which no lane sandbox provides or tolerates, so the command cannot run as written; use a bounded check through the repo's own toolchain, not a host wrapper, host path or CPU stress loop`);
  }
  return out;
}

const FIX_HOW = "run the check through the repo's own toolchain (its virtualenv, lockfile-pinned runner or package scripts) or use a check that does not need it, never a global install";
/** One contract problem per miss: names the validate ids and the tool (or path, or env var), and how to fix the plan (never a global install). */
export function preflightProblems(misses) {
  return (misses ?? []).map((m) => {
    const ids = m.ids.join(", ");
    if (m.kind === "env-var") return `${ids}: uses $${m.tool}, which is unset or empty in the lane environment, so the validate command cannot run as written; set it inside the command or ${FIX_HOW}`;
    if (m.source === "collect") return `${ids}: importing its test modules on the base worktree (pytest --collect-only) failed: needs Python module '${m.tool}'${m.line ? ` (\`${m.line}\`)` : ""}, so the command does not run in the environment that has the test's dependencies; run it the way the repo's CI runs that test path (its working-directory and poetry run / uv run) or ${FIX_HOW}`; // #5753
    if (m.source === "run") return `${ids}: running it on the base worktree stopped before any test ran: needs ${KIND_NAME[m.kind] ?? m.kind} '${m.tool}'${m.line ? ` (\`${m.line}\`)` : ""}, so the validate command cannot run here; ${m.kind === "path" ? "point it at a path the repo or a deliverable has, or " : ""}${FIX_HOW}`;
    return `${ids}: needs ${KIND_NAME[m.kind] ?? m.kind} '${m.tool}'${m.interp ? ` (for ${m.interp})` : ""}, which this host lacks, so the validate command cannot run here; ${FIX_HOW}`;
  });
}

/** #4393: per-command timeout and total budget of the freeze-time runs; a command cut by either is no evidence. */
export const RUN_PROBE_MS = 30000, RUN_BUDGET_MS = 120000;
const TIMEOUT_RC = 124;
// bash sets these itself; they are never "missing from the lane env"
const SHELL_VARS = new Set(["RANDOM", "SECONDS", "LINENO", "PWD", "OLDPWD", "HOME", "UID", "EUID", "PPID", "BASHPID", "IFS", "HOSTNAME", "SHELL", "USER", "PATH", "BASH", "BASH_SOURCE", "BASH_VERSION", "BASH_REMATCH", "PIPESTATUS", "FUNCNAME", "EPOCHSECONDS", "EPOCHREALTIME", "SHLVL", "OPTARG", "OPTIND", "REPLY", "HOSTTYPE", "OSTYPE", "MACHTYPE", "GROUPS"]);

/**
 * `$NAME` / `${NAME}` references (outside single quotes, not escaped) that are unset or empty in `env` and that the command
 * does not assign itself (`NAME=`, `export NAME=`, `for NAME in`). `${NAME:-x}`-style defaults, `${#NAME}` and specials are not flagged.
 */
export function unsetEnvVars(command, env = {}) {
  const s = String(command ?? ""), refs = [];
  let q = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q === "'") { if (ch === "'") q = null; continue; }
    if (ch === "\\") { i++; continue; }
    if (ch === '"') { q = q ? null : '"'; continue; }
    if (ch === "'" && !q) { q = "'"; continue; }
    if (ch !== "$") continue;
    const m = /^\{([A-Za-z_]\w*)(\}|:?[-=+?])|^([A-Za-z_]\w*)/.exec(s.slice(i + 1));
    if (m && (m[3] || m[2] === "}")) refs.push(m[1] ?? m[3]);
  }
  const assigned = (n) => new RegExp(`(^|[\\s;&|(])((export|local|readonly|declare)\\s+)?${n}=|\\bfor\\s+${n}\\s+in\\b`).test(s);
  return [...new Set(refs)].filter((n) => !SHELL_VARS.has(n) && (env[n] === undefined || env[n] === null || env[n] === "") && !assigned(n));
}

// [rc, pattern]: bash could not exec a path (127), python could not open its script, pytest / node --test could not find a file
const PATH_MISSING_RES = [[127, /(?:^|\s)([^\s:'"`]+): No such file or directory/m], [null, /can't open file '([^']+)'/], [null, /file or directory not found: (\S+)/], [null, /Could not find '([^']+)'/]];
const TESTISH_RE = /(^|\/)(tests?|__tests__|spec)\/|\.(test|spec)\.[^/]+$|(^|\/)test_[^/]*\.py$|_test\.(py|go)$/;

/**
 * #4393: why one freeze-time run of a validate command shows it cannot run on this host, or null when it ran (passed, or
 * failed on test content: RED on base is expected), timed out (no evidence) or gave no recognisable reason.
 * A path counts as missing unless `knownPath(path)` (repo-tracked, a deliverable, the repro test) or it looks like a test the
 * builder adds; a module goes through conformance.mjs `missingTool` with `repoHas`, as the post-build gate does.
 * Returns {tool, kind: command|python-module|node-module|path, line} with the output line that showed it.
 */
export function runProbeMiss(r, { repoHas = () => false, command = "", knownPath = () => false } = {}) {
  const rc = r?.rc, out = String(r?.output ?? "");
  if (!Number.isInteger(rc) || rc === 0 || rc === TIMEOUT_RC) return null;
  const lineOf = (needle) => (out.split("\n").find((l) => l.includes(needle)) ?? "").trim().slice(0, 160);
  for (const [onlyRc, re] of PATH_MISSING_RES) {
    const p = onlyRc === null || onlyRc === rc ? re.exec(out)?.[1] : null;
    if (!p) continue;
    if (TESTISH_RE.test(p) || knownPath(p)) return null;
    return { tool: p, kind: "path", line: lineOf(p) };
  }
  const miss = missingTool(r, { repoHas, command });
  return miss ? { ...miss, line: lineOf(miss.tool) } : null;
}

/**
 * #4393: what a freeze-time run may legitimately not find yet: `repoHas` (a name the repo tracks or a deliverable's change
 * text names) and `knownPath` (a tracked file, a deliverable or the repro test, matched as a suffix of an absolute path).
 */
export function knownToContract(contract, files = []) {
  const changes = (Array.isArray(contract?.deliverables) ? contract.deliverables : []).map((d) => String(d?.change ?? "")).join("\n");
  const paths = [...files, ...(contract?.deliverables ?? []).map((d) => d?.path), contract?.repro_test?.path].filter((x) => typeof x === "string" && x).map((x) => x.replace(/^\.\//, "").replace(/\/+$/, ""));
  const segs = new Set(paths.flatMap((x) => x.split("/")));
  const repoHas = (name) => segs.has(name) || segs.has(`${name}.py`) || new RegExp(`(^|[^\\w@/.-])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w/-])`).test(changes);
  const knownPath = (p) => { const rel = String(p).replace(/^\.\//, ""); return paths.some((k) => rel === k || rel.endsWith(`/${k}`) || rel.startsWith(`${k}/`) || rel.includes(`/${k}/`)); };
  return { repoHas, knownPath };
}

const porcelain = (out) => new Map(String(out ?? "").split("\n").filter((l) => l.length > 3).map((l) => [l.slice(3), l.slice(0, 2)]));

/**
 * #4393: run each `contract.validate[]` command (ids in `skipIds` excepted) once through `run({command, timeoutMs, env})`,
 * 30 s each inside a 120 s budget, and classify each with `runProbeMiss`. `git(args)` runs in the worktree: whatever the runs
 * newly created or modified (`git status --porcelain`) is reverted; a path dirty before the runs is never touched.
 * Returns {misses: [{ids, tool, kind, line, source: "run"}], skipped: ids not run (budget), reverted: paths}.
 */
export async function runPreflight({ contract, run, git, env = {}, repoHas = () => false, knownPath = () => false, skipIds = [], now = () => Date.now(), perCommandMs = RUN_PROBE_MS, budgetMs = RUN_BUDGET_MS }) {
  const misses = [], skipped = [], reverted = [];
  const todo = contractCommands(contract).filter((v) => !skipIds.includes(v.id));
  if (!todo.length) return { misses, skipped, reverted };
  const status = async () => porcelain(await git(["status", "--porcelain", "--untracked-files=all"]).catch(() => ""));
  const before = await status(), deadline = now() + budgetMs;
  for (const v of todo) {
    const left = deadline - now();
    if (left <= 0) { skipped.push(v.id); continue; }
    let r;
    try { r = await run({ command: v.command, timeoutMs: Math.min(perCommandMs, left), env }); } catch (e) { r = { rc: 127, output: String(e?.message ?? e) }; }
    const miss = runProbeMiss(r, { repoHas, command: v.command, knownPath });
    if (miss) misses.push({ ids: [v.id], ...miss, source: "run" });
  }
  const after = await status();
  for (const [path, xy] of after) {
    if (before.has(path) || path.includes(" -> ")) continue;
    try { await git(xy === "??" ? ["clean", "-fdq", "--", path] : ["checkout", "--", path]); reverted.push(path); } catch { /* left as is; the scope gate still sees it */ }
  }
  return { misses, skipped, reverted };
}

const JS_ECO = new Set(["pnpm", "npm", "yarn"]);
const SRC_BY_ECO = (eco) => (JS_ECO.has(eco) ? /\.(?:[cm]?[jt]sx?|vue|svelte)$/i : /\.py$/i);
const underDir = (dir, f) => !dir || dir === "." || f === dir || f.startsWith(`${dir}/`);
/**
 * #5447: the failed dependency installs of `results` (depcache prepare rows). One that covers a changed source file of its
 * ecosystem (its dir, "." for the root) is blocking (env.tool_missing, kind dep_install); the rest, and a failure with no
 * ecosystem to place, are logged only. Pure.
 */
export function depInstallFailures({ results = [], changedFiles = [] } = {}) {
  const block = [], logged = [];
  const dirs = (Array.isArray(results) ? results : []).map((r) => r?.dir).filter((d) => d && d !== ".");
  for (const r of Array.isArray(results) ? results : []) {
    if (r?.status !== "failed") continue;
    const label = `${r.eco ?? "dependencies"}${r.dir && r.dir !== "." ? ` in ${r.dir}` : ""}: ${r.reason ?? "install failed"}`;
    const rx = SRC_BY_ECO(r.eco);
    if (r.code === "env.tool_missing") { block.push({ code: "env.tool_missing", kind: "dep_install", tool: r.eco ?? "python", detail: `dependency install stopped (${label}) (environment, not the change)` }); continue; } // #5651
    const hit = r.eco ? changedFiles.find((f) => rx.test(f) && underDir(r.dir, f) && (r.dir && r.dir !== "." ? true : !dirs.some((d) => underDir(d, f)))) : null;
    if (hit) block.push({ code: "env.tool_missing", kind: "dep_install", tool: r.eco, detail: `dependency install failed (${label}) for a package the changed file ${hit} imports (environment, not the change)` });
    else logged.push(`Dependency install failed, unrelated to the changed files: ${label}`);
  }
  return { block, logged };
}

/**
 * #5804: the failed installs of `results` that could not start because the host lacks a tool (depcache's ENOENT
 * `tool not found: ...` reason, or a row coded env.tool_missing, #5651). Each is {tool, label}: the binary named in
 * `spawn <tool> ENOENT` when present, else the ecosystem. Knowable before any session; a retry on this host cannot fix it.
 * Scoped to what the change may need: the root (primary) install always counts; a sub-project install (`dir` other than
 * ".") only when one of `files` (issue-named paths, frozen deliverables) is under its dir. The rest stay with the gate. Pure.
 */
export function toolMissingInstalls(results = [], { files = [] } = {}) {
  const out = [];
  const paths = (Array.isArray(files) ? files : []).map((f) => String(f ?? "").replace(/^\.\//, "")).filter(Boolean);
  for (const r of Array.isArray(results) ? results : []) {
    if (r?.status !== "failed") continue;
    const reason = String(r.reason ?? "");
    if (!/^tool not found\b/i.test(reason) && r.code !== "env.tool_missing") continue;
    const sub = r.dir && r.dir !== "." ? String(r.dir).replace(/^\.\//, "").replace(/\/+$/, "") : null;
    if (sub && !paths.some((f) => underDir(sub, f))) continue; // #5804: a sub-project the change does not place itself in
    const tool = /\bspawn\s+(\S+)\s+ENOENT\b/.exec(reason)?.[1] ?? r.eco ?? "python";
    out.push({ tool, label: `${r.eco ?? "dependencies"}${r.dir && r.dir !== "." ? ` in ${r.dir}` : ""}: ${reason || "tool not found"}` });
  }
  return out;
}

/**
 * #5447: declared vs ran for the FORGE:TRAJECTORY Tests row. Declared: each validate plus the repro_test. Skipped: a
 * declared id named by an env/missing/timeout failure of `failures` (reason = its kind). redGreen: repro BASE=FAILED HEAD=RAN.
 */
export function testRunSummary({ contract, failures = [], repro = null } = {}) {
  const ids = contractCommands(contract).map((c) => c.id);
  const skipped = [];
  for (const f of failures) {
    if (!["validate_env", "validate_missing", "validate_timeout", "repro_env", "dep_install"].includes(f?.kind)) continue;
    const id = f.kind === "repro_env" ? "repro_test" : /validate (\S+)/.exec(String(f.detail))?.[1];
    if (id && ids.includes(id) && !skipped.some((s) => s.id === id)) skipped.push({ id, reason: f.kind });
  }
  const redGreen = repro && repro.base === "FAILED" && repro.head === "RAN" ? 1 : 0;
  return { declared: ids.length, ran: ids.length - skipped.length, redGreen, skipped };
}

/**
 * #5447: tool names the contract's test plan declares in `env` (per row of the #5445 `test_plan` array, or `test_plan.env`);
 * strings, comma lists or {tool}; [] when absent. #5753: a directory the repo tracks (`files`: tracked paths, e.g. `shared`)
 * is never a host tool. Pure.
 */
/** #6447: `env: none` and friends say "no requirement"; they are not host tools. */
const NO_ENV = new Set(["none", "n/a", "na", "-"]);
export function declaredEnv(contract, files = [], { checkIds = [], capabilities = [] } = {}) {
  const plan = contract?.test_plan;
  const rows = Array.isArray(plan) ? plan : [plan];
  // #6523: a live/post-deploy row whose command never names its env value does not need it on this host
  const names = rows.flatMap((r) => {
    const e = r?.env, list = (Array.isArray(e) ? e : typeof e === "string" ? e.split(",") : []).map((x) => String(typeof x === "string" ? x : x?.tool ?? "").trim());
    return /^(?:live|post-deploy)$/i.test(String(r?.level ?? r?.kind ?? "")) && typeof r?.command === "string" ? list.filter((t) => commandNames(r.command, t)) : list;
  });
  const dirs = trackedDirs(files);
  // #6480: a post-deploy / contract check id names a check, not an executable
  const checks = new Set([...(Array.isArray(checkIds) ? checkIds : []), ...(Array.isArray(contract?.requirements) ? contract.requirements.map((r) => r?.check) : [])].filter((x) => typeof x === "string" && x));
  // #6523: an SSH alias / relayed host capability is no host tool; a dotted name that is a tracked repo path is a repo module
  const caps = new Set((Array.isArray(capabilities) ? capabilities : []).map((c) => String(c).toLowerCase()));
  const delivered = (Array.isArray(contract?.deliverables) ? contract.deliverables : []).map((d) => d?.path).filter((x) => typeof x === "string"); // #6571: a module the change adds is untracked yet
  const tracked = [...(Array.isArray(files) ? files.map(String) : []), ...delivered];
  const repoModule = (t) => t.includes(".") && ((p) => tracked.some((f) => f === `${p}.py` || f.endsWith(`/${p}.py`) || f.startsWith(`${p}/`) || f.includes(`/${p}/`)))(t.split(".").join("/"));
  return [...new Set(names.filter((t) => !NO_ENV.has(t.toLowerCase()) && !checks.has(t) && !caps.has(t.toLowerCase()) && /^[\w.+-]+$/.test(t) && isExecutableName(t) && !dirs.has(t) && !repoModule(t)))];
}
/** #6571: a dotted env name whose first segment is a tracked dir or module file (resolves inside the repo, never a host tool). */
export function resolvesInRepo(t, files = []) {
  if (!String(t).includes(".")) return false;
  const first = String(t).split(".")[0];
  return files.some((f) => { const segs = String(f).split("/"); return segs.slice(0, -1).includes(first) || segs.at(-1) === `${first}.py`; });
}
/** #6523: true when `command` has `name` as a whole token (not a substring of a longer word or path segment). */
function commandNames(command, name) {
  return String(command).split(/[^\w.+-]+/).some((tok) => tok === name);
}
/** #6499: distro package names whose binaries differ; a declared package is present when any of its binaries is. */
const ENV_ALIASES = { xvfb: ["xvfb-run", "Xvfb"], chromium: ["chromium-browser"], "chromium-browser": ["chromium"], "postgresql-client": ["psql"], "build-essential": ["gcc", "make"] };
/** #6480: the shell probe for one declared env tool: an executable, a node or venv package, or an importable Python module (stdlib included). */
export function envProbeCommand(t) {
  if (t === "pytest") return "python3 -m pytest --version";
  const names = [t, ...(ENV_ALIASES[t] ?? [])].map(sq).join(" ");
  return `for n in ${names}; do command -v "$n" >/dev/null && exit 0; done; { test -d node_modules/${t} && ! test -e node_modules/.bin/${t}; } || ls -d .venv/lib/python*/site-packages/${t} >/dev/null 2>&1 || python3 -c ${sq(PY_PROBE)} ${sq(t)} >/dev/null 2>&1`;
}
/** #5753: every directory name a tracked path runs through (`shared/detection/x.py` -> shared, detection). */
function trackedDirs(files) {
  const out = new Set();
  for (const f of Array.isArray(files) ? files : []) for (const seg of String(f).split("/").slice(0, -1)) if (seg) out.add(seg);
  return out;
}

/** The prefix of one command segment up to its pytest invocation (bare, path/.venv, `python[3[.x]] -m pytest`, after
 * `poetry|uv [flags] run [flags]` and env assignments), or null. A linear token scan: no backtracking (CodeQL js/redos). */
function pytestPrefix(segment) {
  const toks = [...String(segment).matchAll(/\S+/g)].map((m) => ({ t: m[0], end: m.index + m[0].length }));
  let i = 0;
  while (i < toks.length && /^[A-Za-z_]\w*=/.test(toks[i].t)) i++;
  const base = (t) => t.split("/").pop();
  const isPy = (t) => /^python3?(?:\.\d+)?$/.test(base(t));
  const isPytest = (t) => base(t) === "pytest";
  if (i < toks.length && (toks[i].t === "poetry" || toks[i].t === "uv")) {
    i++;
    while (i < toks.length && toks[i].t.startsWith("-")) i++;
    if (toks[i]?.t !== "run") return null;
    i++;
    while (i < toks.length && toks[i].t.startsWith("-")) {
      const flag = toks[i].t; i++;
      const next = toks[i]?.t;
      if (!flag.includes("=") && next && !next.startsWith("-") && !isPy(next) && !isPytest(next) && toks[i + 1]) i++;
    }
  }
  const t = toks[i]?.t;
  if (!t) return null;
  if (isPytest(t)) return segment.slice(0, toks[i].end);
  if (isPy(t) && toks[i + 1]?.t === "-m" && toks[i + 2]?.t === "pytest") return segment.slice(0, toks[i + 2].end);
  return null;
}
/**
 * #5753: the contract command with `--collect-only -q` after its first pytest invocation (bare, `.venv/bin/python -m`,
 * `poetry run`, `uv run`): one cheap run imports the test modules, so an import error shows at freeze, not in the builder.
 * null when the command runs no pytest. Pure.
 */
export function collectOnlyCommand(command) {
  const parts = String(command ?? "").split(/(&&|\|\||;|\||\n)/);
  for (let i = 0; i < parts.length; i += 2) {
    const pre = pytestPrefix(parts[i]);
    if (pre === null) continue;
    if (/(?:^|\s)--collect-only\b/.test(parts[i])) return null;
    parts[i] = `${pre} --collect-only -q${parts[i].slice(pre.length)}`;
    return parts.slice(0, i + 1).join(""); // later segments (`| tail`, `&& echo`) would hide the collect exit
  }
  return null;
}
const COLLECT_IMPORT_RE = /(?:ModuleNotFoundError|ImportError): No module named '?([\w.]+)'?/;
/**
 * #5753: why a collect-only run (collectOnlyCommand) shows the test module cannot import on this host: a module the repo does
 * not track (`repoHas`) is {tool, kind: "python-module", line}. A passing or empty collection, a timeout, an import of a name
 * the change adds (`cannot import name`) and a repo-owned module are no miss (RED on base is expected). Pure.
 */
export function collectImportMiss(r, { repoHas = () => false } = {}) {
  const rc = r?.rc, out = String(r?.output ?? "");
  if (!Number.isInteger(rc) || rc === 0 || rc === 5 || rc === TIMEOUT_RC) return null;
  const m = COLLECT_IMPORT_RE.exec(out);
  if (!m) return null;
  const tool = m[1].split(".")[0];
  if (!tool || repoHas(tool) || repoHas(m[1])) return null;
  return { tool, kind: "python-module", line: (out.split("\n").find((l) => l.includes(m[0])) ?? "").trim().slice(0, 160) };
}

/** #5590: pytest's built-in fixtures, never host executables. */
const PYTEST_FIXTURES = new Set(["caplog", "capsys", "capfd", "capsysbinary", "capfdbinary", "monkeypatch", "tmp_path", "tmp_path_factory", "tmpdir", "tmpdir_factory", "request", "recwarn", "pytestconfig", "mocker", "doctest_namespace", "cache", "testdir"]);
/** A file name (`depcache.test.mjs`, `conftest.py`) in `env` is a test file, not a host tool; versioned executables (`python3.12`) still pass. */
const SOURCE_FILE_RE = /\.(?:[cm]?[jt]sx?|py|rb|go|rs|java|kt|sh|bash|json|ya?ml|toml|md|txt|lock|cfg|ini)$/;
/** #5590: `env` lists executables only; CamelCase (a class such as FakeRedis), snake_case, pytest-fixture and source-file names are libraries/fixtures/tests, not host tools. Pure. */
export function isExecutableName(t) {
  return !/[A-Z]/.test(t) && !t.includes("_") && !PYTEST_FIXTURES.has(t) && !SOURCE_FILE_RE.test(t);
}

/**
 * #5592: the project-local executable dirs a lane can run tools from: `node_modules/.bin` and a Python in-project `.venv/bin`
 * at the worktree root and next to every tracked manifest (`files`: tracked paths; package.json, pyproject.toml, poetry.lock,
 * uv.lock mark a project dir, so `services/<svc>/.venv/bin` in a monorepo counts). Only dirs that exist; nearest-to-root first.
 * The tool probe and the heavy-shim writer resolve through these (appended after PATH), so both agree on what is runnable.
 */
export function projectBinDirs(wt, files = [], { exists = existsSync, cap = 24 } = {}) {
  const dirs = new Set(["."]);
  for (const f of files) {
    const base = String(f).split("/").pop();
    if (["package.json", "pyproject.toml", "poetry.lock", "uv.lock"].includes(base) && !String(f).split("/").includes("node_modules")) dirs.add(dirname(f));
  }
  const out = [];
  for (const d of [...dirs].sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b))) {
    for (const rel of [".venv/bin", "node_modules/.bin"]) {
      const p = d === "." ? join(wt, rel) : join(wt, d, rel);
      if (exists(p) && out.length < cap) out.push(p);
    }
  }
  return out;
}

/** #5592: `base` PATH with the project-local executable dirs appended (never ahead of what the lane already resolves). */
export const withLocalBins = (base, dirs) => [...String(base ?? "").split(delimiter).filter(Boolean), ...dirs.filter((d) => !String(base ?? "").split(delimiter).includes(d))].join(delimiter);

const PY_MANIFESTS = new Set(["pyproject.toml", "poetry.lock", "uv.lock", "requirements.txt"]);
const normPy = (n) => String(n).toLowerCase().replace(/[-_.]+/g, "-");
const reEsc = (n) => String(n).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** #5683: does manifest text `text` (package.json, pyproject.toml, a requirements file) declare `name` as a dependency? */
function manifestDeclares(base, text, name) {
  if (base === "package.json") {
    try { const j = JSON.parse(text); return ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"].some((k) => j?.[k] && Object.hasOwn(j[k], name)); } catch { return false; }
  }
  const n = reEsc(normPy(name)).replace(/-/g, "[-_.]+");
  if (base === "pyproject.toml") return new RegExp(`["']\\s*${n}(?:\\[[^\\]]*\\])?\\s*(?:[<>=!~;@ ,]|["'])|^\\s*${n}\\s*=`, "im").test(text);
  return new RegExp(`^\\s*${n}(?:\\[[^\\]]*\\])?\\s*(?:[<>=!~;@#]|$)`, "im").test(text);
}
/**
 * #5683: the sub-project dir whose tracked manifest (package.json deps/devDeps/peerDeps, pyproject dependencies, a requirements
 * file) declares `name`, or null. A declared test-plan env name that has an owner is a project dependency the lane prepares
 * (deps.prepare), never a host tool or a lane_tools recipe. `files`: tracked paths; `readFile(path)`: manifest text. Pure.
 */
export function manifestDepOwner(name, files = [], readFile = () => "") {
  for (const f of files) {
    const parts = String(f).split("/"), base = parts[parts.length - 1];
    if (parts.includes("node_modules") || !(base === "package.json" || base === "pyproject.toml" || /^requirements[\w.-]*\.txt$/.test(base))) continue;
    let text = ""; try { text = String(readFile(f) ?? ""); } catch { continue; }
    if (manifestDeclares(base.startsWith("requirements") ? "requirements.txt" : base, text, name)) return posix.dirname(f);
  }
  return null;
}

/** nearest ancestor dir (of `dir`, up to the root ".") holding a tracked Python manifest, or null. */
function nearestPyProject(dir, files) {
  const have = new Set(files.filter((f) => PY_MANIFESTS.has(String(f).split("/").pop()) || /(^|\/)requirements[\w.-]*\.txt$/.test(f)).map((f) => posix.dirname(f)));
  for (let d = dir; ; d = posix.dirname(d)) { if (have.has(d)) return d; if (d === "." || d === "/") return null; }
}
const PYTEST_SEG = /^(\s*(?:[A-Za-z_]\w*=\S*\s+)*)(?:python3?(?:\.\d+)?\s+-m\s+pytest|pytest)\b/;
/**
 * #5683: a bare `python -m pytest` / `pytest` in a sub-project that has a tracked Python manifest and an in-project `.venv`
 * runs through that venv's interpreter. The sub-project is the `cd X &&` directory, else the nearest manifest of the first
 * test path, else the root. `exists(rel)`: repo-relative path check. Unchanged when no manifest or venv applies. Pure.
 */
export function venvPythonRewrite(command, files = [], exists = () => false) {
  const parts = String(command ?? "").split(/(&&|\|\||;|\||\n)/);
  let cwd = ".", changed = false;
  const out = parts.map((seg, i) => {
    if (i % 2) return seg;
    const cd = /^\s*cd\s+(?:"([^"]+)"|'([^']+)'|(\S+))\s*$/.exec(seg);
    if (cd) { const t = (cd[1] ?? cd[2] ?? cd[3]).replace(/^\.\//, "").replace(/\/+$/, ""); cwd = t.startsWith("/") || t.startsWith("$") || t.startsWith("..") ? "?" : posix.join(cwd === "?" ? "." : cwd, t) || "."; return seg; }
    const m = PYTEST_SEG.exec(seg);
    if (!m || cwd === "?") return seg;
    const rest = seg.slice(m[0].length);
    const tp = rest.split(/\s+/).map((x) => x.replace(/::.*$/, "").replace(/^\.\//, "")).find((x) => x && !x.startsWith("-") && /[\w-]\/|\.py$/.test(x) && !x.startsWith("/"));
    const origin = cwd !== "." ? cwd : tp ? posix.dirname(tp) : ".";
    const proj = nearestPyProject(origin, files);
    if (proj === null) return seg;
    const venv = posix.join(proj, ".venv/bin/python");
    if (!exists(venv)) return seg;
    const rel = cwd === "." ? venv : posix.relative(cwd, venv);
    changed = true;
    return `${m[1]}${rel} -m pytest${rest}`;
  });
  return changed ? out.join("") : String(command ?? "");
}

/** #5917: host config defects (not contract misses): a poisoned poetry config fails every host validate as if the change were wrong. */
export function hostEnvDefects(opts = {}) {
  const p = hostPoetryConfigProblem(opts);
  return p ? [p] : [];
}
