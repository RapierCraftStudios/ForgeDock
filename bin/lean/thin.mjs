// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Thin-path lane mode: pure core (#6767, epic #6766; evidence: bench E2, #6743). The thin lane is one plain builder session
 * gated by an independent tester's probes, kept only if they fail on the base tree, with the failures fed back to the SAME
 * session until a stuck detector (not a budget) stops it. This module holds the decisions only (config, manifest parsing, the
 * keep filter, prompts, dispute parsing, the stuck detector, the contract and the FORGE:THIN_PROBES artifact). No I/O, no
 * model call, no clock: lean.mjs wires the effects (slice 2 of #6766); runThinStep below sequences them (every effect injected). No turn or token cap exists here (#6734); the one
 * optional output ceiling of feedbackPrompt is off unless the caller sets it, states its reason and emits THIN_TRUNCATED.
 * Probes are a run artifact (rendered into a FORGE:THIN_PROBES comment), never committed to the target repo (NORTHSTAR #5).
 */
import { deriveLightContract, isTypedBuilderError } from "./lightlane.mjs";
import { ENV_UNRUNNABLE } from "./precheck.mjs";
import { hostRules, RESULT_FILE, IMPLEMENTATION_FILE } from "./prompts.mjs";
import { sanitizeMd } from "./render.mjs";

export const LANE_MODES = Object.freeze(["current", "thin"]);
export const THIN_PROBES_MARKER = "FORGE:THIN_PROBES";
export const DEFAULT_PROBE_TIMEOUT_S = 300; // the precheck timeout (DEFAULT_PRECHECK_TIMEOUT_SECONDS): a runaway guard for one probe, not a quality bar
export const PROBE_TIMEOUT_REASON = "per-probe runaway guard: a probe that never returns would hold the lane; it defaults to the precheck timeout";
/** Why a probe is dropped by the keep filter. A probe is kept only when it fails (assertion, rc 1) on the base tree. */
export const DROP_REASONS = Object.freeze(["passes_on_base", "timeout", "harness_error", "missing", "tester_reported_error", "env_unrunnable"]);
export const STOP_REASONS = Object.freeze(["all_pass", "all_disputed", "no_new_best", "no_commit_no_dispute", "no_ruling"]);
/** Why a kept probe leaves the kept set after the keep filter: the fresh adjudicator ruled it invalid (#6769). Kept out of DROP_REASONS, which are the keep filter's. */
export const ADJUDICATED_INVALID = "adjudicated_invalid";
export const STUCK_ROUNDS = 3;

/** `lean.lane_mode`: anything but "thin" is the current lane. */
export const parseLaneMode = (v) => (String(v ?? "").trim().toLowerCase() === "thin" ? "thin" : "current");

const posInt = (v) => { const s = String(v ?? "").trim(); return /^\d+$/.test(s) && Number(s) > 0 ? Number(s) : null; };
const MODEL = /^[A-Za-z0-9._:[\]-]+$/;

/**
 * forge.yaml lean section -> {laneMode, testerModel, probeTimeoutS, probeTimeoutReason}. `lean.thin_tester_model` defaults to
 * `reviewerModel`; `lean.thin_probe_timeout_s` defaults to `precheckTimeoutS` (else 300). A bad value keeps the default.
 */
export function parseThinConfig(lean = {}, { reviewerModel = null, precheckTimeoutS = null } = {}) {
  const l = lean && typeof lean === "object" ? lean : {};
  const model = String(l.thin_tester_model ?? "").trim();
  return {
    laneMode: parseLaneMode(l.lane_mode ?? l.laneMode),
    testerModel: MODEL.test(model) ? model : reviewerModel,
    probeTimeoutS: posInt(l.thin_probe_timeout_s) ?? posInt(precheckTimeoutS) ?? DEFAULT_PROBE_TIMEOUT_S,
    probeTimeoutReason: PROBE_TIMEOUT_REASON,
  };
}

const str = (v) => (typeof v === "string" ? v : "");
/** One manifest entry, or null when it has no usable id and file. */
function entryOf(m) {
  if (!m || typeof m !== "object" || Array.isArray(m)) return null;
  const id = str(m.id).trim(), file = str(m.file).trim();
  if (!id || !file) return null;
  const base = String(m.base_result ?? "").trim().toLowerCase();
  return { id, file, checks: str(m.checks).trim(), base_result: ["fail", "pass", "error"].includes(base) ? base : "", base_reason: str(m.base_reason).trim(), ...(typeof m.code === "string" ? { code: m.code } : {}) };
}

/** The decoded THIN_PROBES artifact (one comment): {probes, kept, dropped, disputes, rulings, base, rounds, stop, gated, part, codes}, or null when `text` carries no artifact. `part` is {i, n} (1/1 for a single comment); `codes` maps id to code for a part that carries only code. */
export function parseThinArtifact(text) {
  const s = String(text ?? "");
  if (!s.includes(THIN_PROBES_MARKER)) return null;
  const from = s.slice(s.indexOf(THIN_PROBES_MARKER));
  const m = /```json\n([\s\S]*?)\n```/.exec(from);
  if (!m) return null;
  try {
    const j = JSON.parse(m[1]);
    if (!j || typeof j !== "object") return null;
    const pm = /^[^>]*?\bpart=(\d+)\/(\d+)/.exec(from);
    const codes = {};
    if (j.code && typeof j.code === "object") for (const [k, v] of Object.entries(j.code)) if (typeof v === "string") codes[k] = v;
    return {
      base: str(j.base), probes: (Array.isArray(j.probes) ? j.probes : []).map(entryOf).filter(Boolean),
      kept: Array.isArray(j.kept) ? j.kept.map(String) : [], dropped: j.dropped && typeof j.dropped === "object" ? { ...j.dropped } : {},
      disputes: j.disputes && typeof j.disputes === "object" ? { ...j.disputes } : {}, rulings: j.rulings && typeof j.rulings === "object" ? { ...j.rulings } : {},
      rounds: Number.isInteger(j.rounds) ? j.rounds : null, stop: str(j.stop) || null, gated: str(j.gated) || null, issue: str(j.issue) || null,
      part: pm ? { i: Number(pm[1]), n: Number(pm[2]) } : { i: 1, n: 1 }, codes,
    };
  } catch { return null; }
}

const PIECE = "@@"; // #6776: a probe too large for one comment is stored as `<id>@@<k>/<m>` pieces, joined back losslessly
function joinCode(codes, p) {
  if (typeof codes[p.id] === "string") return codes[p.id];
  const pieces = Object.keys(codes).filter((k) => k.startsWith(`${p.id}${PIECE}`)).map((k) => { const m = /^(\d+)\/(\d+)$/.exec(k.slice(p.id.length + PIECE.length)); return m ? { k: Number(m[1]), m: Number(m[2]), v: codes[k] } : null; }).filter(Boolean);
  if (pieces.length) { const m = pieces[0].m; const by = new Map(pieces.filter((x) => x.m === m).map((x) => [x.k, x.v])); if (by.size === m && [...by.keys()].every((k) => k >= 1 && k <= m)) return Array.from({ length: m }, (_, i) => by.get(i + 1)).join(""); }
  return p.code ?? "";
}

/**
 * The newest complete THIN_PROBES artifact of an issue's comments, or null: a relaunched lane rebuilds its probes from it instead of
 * running the tester again. Only a comment `trusted(c)` accepts counts (a probe is executed code, #6756). A multi-part artifact is joined
 * by part index (a later comment replaces an earlier one of the same part) and is returned only when every part is present. -> the
 * parseThinArtifact shape with `probes[].code` filled from the parts.
 */
export function readThinArtifact(comments, { trusted = () => false } = {}) {
  const parts = (Array.isArray(comments) ? comments : []).filter((c) => /^\s*<!--\s*FORGE:THIN_PROBES\b/.test(String(c?.body ?? "")) && trusted(c)).map((c) => parseThinArtifact(c.body)).filter(Boolean);
  if (!parts.length) return null;
  const n = parts[parts.length - 1].part.n, byIdx = new Map();
  for (const p of parts) if (p.part.n === n) byIdx.set(p.part.i, p);
  for (let i = 1; i <= n; i++) if (!byIdx.has(i)) return null;
  const head = byIdx.get(1), codes = {};
  for (let i = 1; i <= n; i++) Object.assign(codes, byIdx.get(i).codes);
  return { ...head, part: { i: 1, n }, probes: head.probes.map((p) => ({ ...p, code: joinCode(codes, p) })) };
}

/** A tester's manifest.json (a JSON list, its text, or a FORGE:THIN_PROBES comment) -> normalized entries; unusable input is []. Duplicate ids keep the first. */
export function parseManifest(input) {
  let list = input;
  if (typeof input === "string") {
    const art = parseThinArtifact(input);
    if (art) return art.probes;
    try { list = JSON.parse(input); } catch { return []; }
  }
  if (list && !Array.isArray(list) && Array.isArray(list.probes)) list = list.probes;
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  return list.map(entryOf).filter((e) => e && !seen.has(e.id) && seen.add(e.id));
}

/**
 * The keep filter: only a probe that FAILS on the base tree is an oracle. `results` is {id: {rc, timedOut?, envUnrunnable?, code?}} from
 * running every probe on the base tree. -> {kept: [ids], dropped: {id: reason}, noOracle}. An empty `kept` is THIN_NO_ORACLE.
 */
export function keepRedOnBase({ manifest = [], results = {} } = {}) {
  const kept = [], dropped = {};
  for (const m of parseManifest(manifest)) {
    const r = results?.[m.id];
    const rc = Number.isInteger(r?.rc) ? r.rc : null;
    let why = null;
    if (!r) why = "missing";
    else if (r.envUnrunnable === true || r.code === ENV_UNRUNNABLE) why = "env_unrunnable";
    else if (r.timedOut === true || rc === 124) why = "timeout";
    else if (rc === 0) why = "passes_on_base";
    else if (rc === null || rc < 0 || rc >= 2) why = "harness_error";
    else if (m.base_result === "error") why = "tester_reported_error";
    if (why) dropped[m.id] = why; else kept.push(m.id);
  }
  return { kept, dropped, noOracle: kept.length === 0 };
}

/**
 * The text a tester may see: the issue only when its author is trusted (security #6756), plus trusted comments. `trusted` is the
 * caller's predicate (isTrustedIssueComment). -> {ok, text}; an untrusted author gives ok false and no text.
 */
export function trustedIssueText({ title = "", body = "", authorTrusted = false, comments = [], trusted = () => false } = {}) {
  if (authorTrusted !== true) return { ok: false, text: "" };
  const extra = (Array.isArray(comments) ? comments : []).filter((c) => trusted(c) && typeof c?.body === "string" && c.body.trim()).map((c) => c.body.trim());
  return { ok: true, text: [`# ${String(title ?? "").trim()}`, String(body ?? "").trim(), ...extra].filter(Boolean).join("\n\n") };
}

/**
 * The independent tester's prompt: author-trusted issue text and the base tree only. No diff, no context pack, no plan, no builder
 * output exist as parameters. Probes are executable scripts in the repo's own toolchain: exit 1 = assertion failure, 0 = pass,
 * >=2 = harness error, reading $TREE, described by a manifest.json.
 */
export function testerPrompt({ issueText, treeDir, probeDir, envNote = "", probeTimeoutS = DEFAULT_PROBE_TIMEOUT_S } = {}) {
  return `You are an independent acceptance tester. Below is a GitHub issue for the repository checked out at ${treeDir} (a plain copy of the base commit). You have NOT seen any fix. Write acceptance PROBES: scripted checks of the BEHAVIOUR the issue asks for, such that a correct fix makes them pass and the current (unfixed) tree makes them fail.

Rules:
- Write probes only under ${probeDir}/. Do not modify anything under ${treeDir} (copy files elsewhere if a probe needs a patched copy). Never look for the fix, other probe directories or git history.
- Each probe is an executable script (p1.sh, p2.sh, ...) run with cwd=$TREE (env var TREE = the tree root). Use the repository's own toolchain and test runner. Exit codes: 1 = an assertion about the behaviour failed, 0 = the behaviour is correct, 2 or more = harness error (setup, import, syntax). A probe that cannot fail by assertion on the base tree is wrong. Max ${probeTimeoutS}s each.
- Test the behaviour through interfaces the issue itself names (existing functions, CLIs, scripts, endpoints, files). Do not depend on new function, module or file names the issue does not dictate: a valid alternative implementation must pass. Execute the code; do not grep the source for strings as a proxy. Do not assert on test counts or implementation structure.
${envNote ? `- ${envNote}\n` : ""}- Keep it small: a few probes, each checking one distinct behaviour from the issue's stated problem or expected result. Run every probe against the unfixed tree and confirm it fails by assertion (exit 1) for the right reason.
- Write ${probeDir}/manifest.json: a JSON list of {"id":"p1","file":"p1.sh","checks":"<one line>","base_result":"fail|pass|error","base_reason":"<one line>"}. If no meaningful probe can be written and run, write an empty list and a NO_ORACLE.txt with the reason.
- Final answer: one line saying how many probes you wrote.

=== ISSUE ===
${issueText}`;
}

const fence = (s) => { const t = String(s ?? ""); let f = "```"; while (t.includes(f)) f += "`"; return f; };

/**
 * The feedback message that resumes the builder session: each failing probe with its code and output. A probe may itself be wrong;
 * the builder says `DISPUTE <id>: <reason>` instead of changing code. No size caps. `maxOutputChars` is an optional runaway ceiling
 * (off by default); when it cuts a probe's output (the tail is kept) `onTruncate({event:"THIN_TRUNCATED", ...})` is called.
 */
export function feedbackPrompt({ failing = [], maxOutputChars = null, truncateReason = "", onTruncate = () => {} } = {}) {
  const cap = posInt(maxOutputChars);
  const parts = ["Independent acceptance probes, written by a separate tester from the issue text alone (it never saw your code), were run against your current change. They are not part of the repository. These still fail:\n"];
  for (const p of Array.isArray(failing) ? failing : []) {
    let out = String(p?.output ?? "");
    if (cap && out.length > cap) {
      onTruncate({ event: "THIN_TRUNCATED", what: "probe_output", probe: p.id, dropped_chars: out.length - cap, ceiling_chars: cap, reason: truncateReason || "output ceiling set by the caller" });
      out = out.slice(out.length - cap);
    }
    const code = String(p?.code ?? "");
    parts.push(`### probe ${p?.id}${p?.checks ? `: ${p.checks}` : ""}\n${fence(code)}bash\n${code}\n${fence(code)}\nExit ${p?.rc ?? "?"}. Output:\n${fence(out)}\n${out}\n${fence(out)}\n`);
  }
  parts.push("A probe may itself be wrong: it encodes a tester's reading of the issue. If you believe a probe is wrong, do not change code for it; reply with a line `DISPUTE <probe id>: <reason>` for it. Otherwise fix the code, run the relevant tests and commit.");
  if ((Array.isArray(failing) ? failing : []).some((p) => p?.kind === "check")) parts.push("A declared check (id check<N>) may fail for a reason unrelated to your change (a flaky or environment failure, or a test of code your change does not touch). If you believe so, do not change code for it; reply with a line `DISPUTE check<N>: <reason>` naming the evidence in its output. A neutral adjudicator rules on it; a check it rules unrelated is no longer charged to this lane (CI still runs it).");
  return parts.join("\n");
}

/** `DISPUTE <id>: <reason>` lines of a builder reply (anywhere in a line: bullets, bold and backticks included) -> {id: reason}. Only ids in `ids` (when given) count; a later line for the same id wins. The reason runs to the next DISPUTE line. */
const tidy = (t) => String(t).replace(/^[\s:*`]+/, "").replace(/[\s*`]+$/, "");
export function parseDisputes(text, ids = null) {
  const known = Array.isArray(ids) ? new Set(ids.map(String)) : null;
  const out = {};
  let cur = null;
  for (const line of String(text ?? "").split("\n")) {
    const m = /DISPUTE\s+([A-Za-z0-9_.-]+?)[`*_\s]*:?[`*_\s]*(?::|\s|$)(.*)$/.exec(line);
    if (m) { cur = !known || known.has(m[1]) ? m[1] : null; if (cur) out[cur] = tidy(m[2]); continue; }
    if (cur && line.trim()) out[cur] = `${out[cur]}\n${tidy(line)}`.trim();
    else if (cur && !line.trim()) cur = null;
  }
  return out;
}

/** The fresh adjudicator's prompt: the issue, one disputed probe and the builder's reason. It rules valid or invalid. */
export function adjudicatePrompt({ issueText, probe, code, output = "", reason = "", kind = "probe", changed = [], strict = false } = {}) {
  const c = String(code ?? ""), o = String(output ?? "");
  const tail = strict ? `\n\nA previous reply to this question could not be read. Answer with that single line only: no markdown, no other text.` : "";
  if (kind === "check") return checkAdjudicatePrompt({ issueText, probe, command: c, output: o, reason, changed }) + tail;
  return `You are a neutral adjudicator. An independent tester wrote an acceptance probe from a GitHub issue; the builder disputes it as wrong. Decide whether the probe correctly encodes behaviour the issue asks for.

A probe is invalid when it asserts behaviour the issue does not state or contradicts it, depends on an implementation detail a correct alternative need not share, or fails for a reason unrelated to the issue (setup, environment). It is valid when a correct implementation of the issue must pass it.

=== ISSUE ===
${issueText}

=== PROBE ${probe?.id ?? ""}${probe?.checks ? `: ${probe.checks}` : ""} ===
${fence(c)}bash\n${c}\n${fence(c)}
Output on the builder's tree:
${fence(o)}\n${o}\n${fence(o)}

=== BUILDER'S DISPUTE ===
${reason}

Reply with exactly one line: \`RULING <valid|invalid>: <one-sentence reason>\`${tail}`;
}

/** #6933: the adjudicator's prompt for a disputed declared check: is its failure caused by the change, or unrelated (flake, environment, untouched code)? */
function checkAdjudicatePrompt({ issueText, probe, command, output, reason, changed }) {
  const files = (Array.isArray(changed) ? changed : []).map(String).filter(Boolean);
  return `You are a neutral adjudicator. A builder changed a repository to resolve a GitHub issue. One of the repository's declared checks (a test or lint command) fails on the builder's tree, and the builder says the failure is unrelated to the change. Decide whether the failure is caused by the change.

Rule invalid (unrelated) only when the output shows the failure does not come from the change: an environment or setup error (missing service, network, tool, permission, timeout), a flaky or order-dependent test, or a failing test of code the change does not touch and does not affect. Rule valid when the failure is or plausibly may be caused by the change (a test of a changed file or of behaviour it alters, an import or type error in changed code, a lint error in a changed file), or when the output is not enough to tell.

=== ISSUE ===
${issueText}

=== FILES THE CHANGE TOUCHES ===
${files.length ? files.join("\n") : "(not available)"}

=== CHECK ${probe?.id ?? ""} ===
${fence(command)}bash\n${command}\n${fence(command)}
Output on the builder's tree:
${fence(output)}\n${output}\n${fence(output)}

=== BUILDER'S DISPUTE ===
${reason}

Reply with exactly one line: \`RULING <valid|invalid>: <one-sentence reason>\` (valid = caused by the change, the builder must fix it; invalid = unrelated to the change)`;
}

/**
 * The adjudicator's verdict: {ruling: "valid"|"invalid"|null, reason, raw}. The last RULING line wins. A line may carry markdown decoration
 * (list marker, quote, heading, bold, backticks) and any separator (`RULING invalid:`, `RULING: invalid -`, `**RULING** — <invalid>`), the same
 * tolerance parseDisputes has (#6969). No readable ruling is null, with `raw` (the reply's start) so the event shows what the adjudicator said.
 */
export function parseRuling(text) {
  const src = String(text ?? "");
  let out = { ruling: null, reason: "" };
  for (const line of src.split(/\r?\n/)) {
    const m = /^\s*(?:(?:[-+>#]+|\d+[.)])\s*)*[*_`]*\s*RULING\b[*_`]*\s*[:=\-\u2013\u2014]?\s*[*_`<]*\s*(valid|invalid)(?![\w|/-])\s*[*_`>]*\s*[:.\-\u2013\u2014]?\s*(.*?)[*_`]*\s*$/i.exec(line);
    if (m) out = { ruling: m[1].toLowerCase(), reason: m[2].trim() };
  }
  return out.ruling ? out : { ...out, raw: src.trim().slice(0, 300) };
}

/**
 * The stuck detector (#6766): stuck, never budgeted, so there is no turn, token or round cap. Two checkpoints:
 *  - gate({passed, failing, disputed}) after each probe run: stops `all_pass` (nothing failing), `all_disputed` (every failing
 *    probe already disputed), or `no_new_best` (3 consecutive gate rounds whose pass count did not beat the best so far);
 *  - builderRound({committed, disputes}) after each resumed builder round: stops `no_commit_no_dispute` when it changed nothing
 *    and disputed nothing new.
 * Each returns {stop: false} or {stop: true, reason}. Pure state in a closure; `state()` is for the run log.
 */
export function makeStuckDetector({ stallRounds = STUCK_ROUNDS } = {}) {
  const limit = posInt(stallRounds) ?? STUCK_ROUNDS;
  let best = -1, since = 0, rounds = 0;
  const stop = (reason) => ({ stop: true, reason });
  return {
    gate({ passed = 0, failing = [], disputed = [] } = {}) {
      rounds++;
      const fails = Array.isArray(failing) ? failing : [], off = new Set(Array.isArray(disputed) ? disputed : []);
      if (!fails.length) return stop("all_pass");
      if (fails.every((id) => off.has(id))) return stop("all_disputed");
      if (passed > best) { best = passed; since = 0; } else since++;
      return since >= limit ? stop("no_new_best") : { stop: false };
    },
    builderRound({ committed = false, disputes = 0 } = {}) {
      const n = Array.isArray(disputes) ? disputes.length : Object.keys(disputes && typeof disputes === "object" ? disputes : {}).length || Number(disputes) || 0;
      return !committed && n === 0 ? stop("no_commit_no_dispute") : { stop: false };
    },
    state: () => ({ best, since, rounds }),
  };
}

const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
/** The command that runs one kept probe against the tree in the cwd (the probe reads $TREE). */
export const probeCommand = ({ file, dir }) => `TREE="$PWD" bash ${shq(`${String(dir).replace(/\/+$/, "")}/${file}`)}`;

/** #6796: the files a tester left next to its probe scripts (helpers a probe sources), held in memory: {fs, dir, keep: names the caller seals itself}. Directories and unreadable entries are not held. */
export async function snapshotProbeDir({ fs, dir, keep = new Set() }) {
  const held = new Map();
  let names = []; try { names = (await fs.list?.(dir)) ?? []; } catch { names = []; }
  for (const name of names) {
    if (keep.has(name)) continue;
    try { held.set(name, String(await fs.read(`${dir}/${name}`))); } catch { /* a directory or unreadable entry: not held, so the seal removes it */ }
  }
  return held;
}

/**
 * #6935: entries a probe run itself leaves in its own directory (interpreter bytecode caches, test-runner caches, a dependency install).
 * They are never the tester's state and never trusted as probe code, so the seal still removes them, but it does not report them:
 * they are not tampering. Matched by name only; a held file of the same name is still restored and reported like any other.
 */
const GENERATED_DIRS = new Set(["__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".hypothesis", ".tox", ".nox", "node_modules", ".npm", ".yarn", ".pnpm-store", ".cache", ".eslintcache", ".turbo", ".gradle", ".coverage"]);
export const isGeneratedProbeEntry = (name) => { const n = String(name ?? ""); return GENERATED_DIRS.has(n) || /\.py[co]$/.test(n) || /^\.coverage\./.test(n); };

/** #6796: put the held helper files back and remove every other entry from the probe directory; returns [{file, missing, extra}] for each repair. Generated entries (#6935) are removed but not returned. */
export async function sealProbeDir({ fs, dir, held, keep = new Set() }) {
  const fixed = [];
  let names = null; try { names = await fs.list?.(dir); } catch { names = null; }
  if (!Array.isArray(names)) return fixed; // no list seam: only the manifest scripts are sealed
  const drop = async (path) => { try { await (fs.rmdir ?? fs.rm)?.(path); } catch { /* the write below still replaces a file */ } }; // a symlink or directory in the way is removed, never followed
  for (const name of names) {
    if (keep.has(name) || held.has(name)) continue;
    await drop(`${dir}/${name}`);
    if (!isGeneratedProbeEntry(name)) fixed.push({ file: name, missing: false, extra: true });
  }
  for (const [name, want] of held) {
    const path = `${dir}/${name}`;
    let have = null; try { have = String(await fs.read(path)); } catch { have = null; }
    if (have === want && names.includes(name)) continue;
    await drop(path); await fs.write(path, want);
    fixed.push({ file: name, missing: have === null, extra: false });
  }
  return fixed;
}

/** deriveLightContract plus one validate row per kept probe command (after the builder's own). {probes: [{id, command}]}. */
export function thinContract({ probes = [], ...light } = {}) {
  const c = deriveLightContract(light);
  const have = new Set(c.validate.map((v) => v.command));
  const extra = (Array.isArray(probes) ? probes : []).map((p) => String(p?.command ?? "").trim()).filter((cmd) => cmd && !have.has(cmd));
  return { ...c, validate: [...c.validate.map((v) => v.command), ...new Set(extra)].map((command, i) => ({ id: `V${i + 1}`, command })) };
}

/** JSON that is safe inside a markdown fence and an HTML comment body: backticks and angle brackets become \u escapes. */
const safeJson = (v) => JSON.stringify(v, null, 1).replace(/`/g, "\\u0060").replace(/</g, "\\u003c").replace(/>/g, "\\u003e");

const safeLine = (t) => sanitizeMd(t).replace(/[<>`\n]/g, " ");
const PART_BUDGET = 58000; // below MAX_COMMENT_CHARS (render.mjs): a part is one GitHub comment

/**
 * The FORGE:THIN_PROBES comment: a run artifact, rebuildable from GitHub, never committed to the target repo. Carries every probe
 * (manifest entry plus its code), the kept ids, the dropped ids with reasons, disputes and rulings, and once the lane ends its rounds
 * and stop reason. parseManifest / parseThinArtifact read it back.
 */
export function renderThinArtifact({ base = "", manifest = [], code = {}, kept = [], dropped = {}, disputes = {}, rulings = {}, rounds = null, stop = null, gated = null, issueHash = null } = {}) {
  const probes = parseManifest(manifest).map((m) => ({ ...m, code: typeof code?.[m.id] === "string" ? code[m.id] : (m.code ?? "") }));
  return renderPart(probes, { base: String(base ?? ""), probes, kept: kept.map(String), dropped, disputes, rulings, ...(rounds != null ? { rounds } : {}), ...(stop ? { stop } : {}), ...(gated ? { gated: String(gated) } : {}), ...(issueHash ? { issue: String(issueHash) } : {}) }, { kept, dropped, disputes, rulings, rounds, stop }, "");
}

function renderPart(probes, json, { kept, dropped, disputes, rulings, rounds, stop }, partAttr, title = "Thin-path acceptance probes") {
  const lines = probes.map((p) => safeLine(`- ${p.id}: ${p.checks || p.file}: ${kept.includes(p.id) ? "kept" : `dropped (${dropped[p.id] ?? "unknown"})`}${disputes[p.id] ? `, disputed${rulings[p.id] ? ` (ruled ${rulings[p.id]})` : ""}` : ""}`));
  const tail = stop ? `\nStopped: ${safeLine(stop)}${rounds != null ? ` after ${Number(rounds) || 0} round(s)` : ""}.` : "";
  return `<!-- ${THIN_PROBES_MARKER} v1${partAttr} -->\n## ${title}\nIndependent probes written from the issue text and the base tree only. A run artifact: not committed to the repository.\n${lines.join("\n")}${tail}\n\n\`\`\`json\n${safeJson(json)}\n\`\`\`\n`;
}

/**
 * renderThinArtifact as one or more comments, each within `max` chars (GitHub's comment limit, #6769): part 1 holds the summary and the
 * probes without their code, the following parts pack the code. Nothing is cut: one probe whose own code exceeds a comment is split into pieces across parts (#6776). readThinArtifact joins them again.
 */
export function renderThinArtifactParts({ max = PART_BUDGET, ...a } = {}) {
  const whole = renderThinArtifact(a);
  if (whole.length <= max) return [whole];
  const probes = parseManifest(a.manifest).map((m) => ({ ...m, code: typeof a.code?.[m.id] === "string" ? a.code[m.id] : (m.code ?? "") }));
  const rest = { kept: (a.kept ?? []).map(String), dropped: a.dropped ?? {}, disputes: a.disputes ?? {}, rulings: a.rulings ?? {}, rounds: a.rounds ?? null, stop: a.stop ?? null };
  const meta = { base: String(a.base ?? ""), probes: probes.map(({ code, ...p }) => p), kept: rest.kept, dropped: rest.dropped, disputes: rest.disputes, rulings: rest.rulings, ...(a.rounds != null ? { rounds: a.rounds } : {}), ...(a.stop ? { stop: a.stop } : {}), ...(a.gated ? { gated: String(a.gated) } : {}), ...(a.issueHash ? { issue: String(a.issueHash) } : {}) };
  const chunks = [{}];
  const room = max - 900, fits = (o) => safeJson({ code: o }).length <= room;
  const add = (key, c) => { const cur = chunks[chunks.length - 1]; if (Object.keys(cur).length && !fits({ ...cur, [key]: c })) chunks.push({ [key]: c }); else cur[key] = c; };
  for (const p of probes) {
    if (fits({ [p.id]: p.code })) { add(p.id, p.code); continue; }
    // #6776: lossless split of one oversize probe into pieces that each fit one comment (never a silent cut)
    const pieces = []; let rest = p.code;
    while (rest.length) {
      let len = Math.min(rest.length, Math.max(1, room)); // shrink until the escaped piece fits
      while (len > 1 && !fits({ [`${p.id}${PIECE}${pieces.length + 1}/999`]: rest.slice(0, len) })) len = Math.floor(len * 0.8);
      pieces.push(rest.slice(0, len)); rest = rest.slice(len);
    }
    pieces.forEach((c, k) => { if (Object.keys(chunks[chunks.length - 1]).length) chunks.push({}); add(`${p.id}${PIECE}${k + 1}/${pieces.length}`, c); });
  }
  const n = 1 + chunks.filter((c) => Object.keys(c).length).length;
  const out = [renderPart(probes, meta, rest, ` part=1/${n}`)];
  chunks.filter((c) => Object.keys(c).length).forEach((c, k) => out.push(renderPart([], { code: c }, { ...rest, kept: [] }, ` part=${k + 2}/${n}`, `Thin-path acceptance probes (code, part ${k + 2} of ${n})`)));
  return out;
}

/** The issue class of a lane: the first `type:<x>` label (lower-cased), else "unclassified". No title or body guessing: labels only. */
export function issueClass(labels = []) {
  for (const l of Array.isArray(labels) ? labels : []) {
    const m = /^type:\s*([^\s]+)\s*$/i.exec(String(l?.name ?? l ?? "").trim());
    if (m) return m[1].toLowerCase();
  }
  return "unclassified";
}

/**
 * The thin lane's one builder prompt: plain (resolve the issue in the repo's own style, test, commit), no plan, no frozen contract,
 * no failing-test-first ritual. The independent probes arrive later as a resume of this same session.
 */
export function thinBuildPrompt(n, opts = {}) {
  return `Resolve issue #${n} (read it with gh issue view ${n} --comments) in ONE session. There is no plan step and no frozen contract.

${hostRules(opts)}

Make the change the issue asks for, in the repository's own style and toolchain. Run the tests that cover what you changed (add or update tests where that is natural), run the repo's formatter on the files you changed, and commit. Do not push or touch GitHub.

After you finish, the engine runs independent acceptance checks, written by a separate tester from the issue text alone, against your commit and the repo's declared checks, and resumes this session with whatever still fails.

When done and committed, write ${IMPLEMENTATION_FILE} (markdown, no HTML comments):
### Approach
### Changes   (file: what)
### Verification   (each test command and its result)

Finally write ${RESULT_FILE}: {"status":"fixed","summary":"one line"}. If the issue is invalid, already fixed or blocked, write {"status":"invalid"|"already-fixed"|"blocked","summary":"<why>"} and stop.`;
}

export const THIN_TESTER_SYSTEM = "You are an independent acceptance tester. Write executable probes only under the probe directory you are given; never modify the repository tree. Reply in one line.";

const ids = (xs) => xs.map((x) => x.id);

/**
 * Adjudicate the builder's fresh disputes (#6769). `st` is the lane's probe state {kept (mutated in place), dropped, rulings, ruledValid (Set),
 * disputeLog}; `ctx.adjudicate({probe, code, output, reason}) -> {ruling, reason}|null` is one fresh session per dispute. `invalid` removes the
 * probe from `kept` (recorded as adjudicated_invalid), `valid` leaves it kept and failing so it goes back to the builder.
 * #6969: a reply with no readable ruling is asked once more ({strict: true}); still unreadable, the dispute falls back to `valid` (fail closed:
 * the probe or check stays charged, as if upheld; the event carries `fallback: "unparsed"` and the reply's start). Only no reply at all
 * (adjudicate returned null or threw, e.g. no trusted issue text) is `unruled`.
 * Without ctx.adjudicate nothing is adjudicated and every dispute stands (the slice-2 behaviour). -> {unruled, invalid, valid, standing}.
 */
async function adjudicateOne(ctx, args) {
  const call = async (extra) => { try { return await ctx.adjudicate({ ...args, ...extra }); } catch (e) { if (isTypedBuilderError(e)) throw e; return null; } };
  const ok = (a) => a?.ruling === "valid" || a?.ruling === "invalid";
  let a = await call({});
  if (!a || typeof a !== "object") return { ruling: null, reason: "" };
  if (ok(a)) return { ruling: a.ruling, reason: String(a.reason ?? "") };
  const first = a;
  a = await call({ strict: true });
  if (ok(a)) return { ruling: a.ruling, reason: String(a.reason ?? ""), retried: true };
  return { ruling: "valid", reason: "", retried: true, fallback: "unparsed", raw: String((a && typeof a === "object" ? a.raw : null) ?? first.raw ?? "").slice(0, 300) };
}
const adjEvent = (r) => ({ ruling: r.ruling, reason: String(r.reason ?? "").slice(0, 300), ...(r.retried ? { retried: true } : {}), ...(r.fallback ? { fallback: r.fallback, raw: r.raw } : {}) });
export async function adjudicateDisputes(ctx, st, fresh, outputs = {}, checks = []) {
  const ev = typeof ctx?.ev === "function" ? ctx.ev : () => {};
  const out = { unruled: [], invalid: [], valid: [], standing: { ...fresh } };
  const cs = checkState(st);
  for (const [id, reason] of Object.entries(fresh)) {
    const chk = (Array.isArray(checks) ? checks : []).find((c) => c.id === id);
    if (chk) { // #6933: a disputed declared check; `invalid` = unrelated to the change: no longer charged to this lane
      cs.checkDisputeLog[id] = reason;
      if (typeof ctx?.adjudicate !== "function") continue;
      const r = await adjudicateOne(ctx, { probe: { id, checks: "a check the repo declares" }, code: chk.command, output: String(chk.output ?? ""), reason, kind: "check" });
      const ruling = r.ruling;
      ev({ event: "THIN_ADJUDICATED", check: id, command: chk.command, ...adjEvent(r) });
      if (ruling === "invalid") { delete out.standing[id]; cs.checkRulings[chk.command] = "invalid"; cs.excusedChecks.add(chk.command); out.invalid.push(id); }
      else if (ruling === "valid") { delete out.standing[id]; cs.checkRulings[chk.command] = "valid"; cs.checkRuledValid.add(chk.command); out.valid.push(id); }
      else out.unruled.push(id);
      continue;
    }
    st.disputeLog[id] = reason;
    if (typeof ctx?.adjudicate !== "function") continue;
    const probe = st.kept.find((m) => m.id === id);
    if (!probe) continue;
    const r = await adjudicateOne(ctx, { probe, code: probe.code ?? "", output: String(outputs?.[id]?.output ?? ""), reason });
    const ruling = r.ruling;
    ev({ event: "THIN_ADJUDICATED", probe: id, ...adjEvent(r) });
    if (ruling === "invalid") { delete out.standing[id]; st.rulings[id] = "invalid"; st.dropped[id] = ADJUDICATED_INVALID; st.kept.splice(st.kept.findIndex((m) => m.id === id), 1); out.invalid.push(id); }
    else if (ruling === "valid") { delete out.standing[id]; st.rulings[id] = "valid"; st.ruledValid.add(id); out.valid.push(id); }
    else out.unruled.push(id);
  }
  return out;
}

/**
 * #6933: the lane's declared-check state on the probe state `st` (created on first use): stable ids by command (check1.. in first-seen
 * order, so a dispute names the same check across rounds), the commands an adjudicator ruled unrelated (excused: never charged again
 * in this lane; CI still runs them), the ones it ruled related (no further dispute), and the builder's reasons by id.
 */
export function checkState(st) {
  st.checkIds ??= {}; st.excusedChecks ??= new Set(); st.checkRuledValid ??= new Set(); st.checkRulings ??= {}; st.checkDisputeLog ??= {};
  return st;
}
/** #6933: raw failing declared checks [{command, rc, output}] -> the charged ones [{id, command, rc, output}]: stable ids, excused commands left out. */
export function chargeChecks(st, failing = []) {
  const cs = checkState(st);
  const out = [];
  for (const c of Array.isArray(failing) ? failing : []) {
    const command = String(c?.command ?? "");
    if (cs.excusedChecks.has(command)) continue;
    cs.checkIds[command] ??= `check${Object.keys(cs.checkIds).length + 1}`;
    out.push({ ...c, id: cs.checkIds[command], command });
  }
  return out;
}
/** #6933: what a stop's failing set is made of, for the run log (thin_stuck_rate by kind). */
export const failingKind = (probeFail = [], checkFail = []) => (probeFail.length && checkFail.length ? "mixed" : probeFail.length ? "probe" : checkFail.length ? "check" : "none");

const failFeedback = (open, checkFail, pr, ruledValid, st = {}) => { const cs = checkState(st); return feedbackPrompt({ failing: [
  ...open.map((m) => ({ id: m.id, checks: `${m.checks ?? ""}${ruledValid.has(m.id) ? " (a neutral adjudicator ruled this probe valid: fix the code)" : ""}`.trim(), code: m.code, rc: pr[m.id]?.rc, output: pr[m.id]?.output })),
  ...checkFail.map((c) => ({ id: c.id, kind: "check", checks: `a check the repo declares${cs.checkRuledValid.has(c.command) ? " (a neutral adjudicator ruled this failure caused by the change: fix it)" : ""}`, code: c.command, rc: c.rc, output: c.output })),
] }); };
/** #6933: the ids the builder may dispute this round: open probes and failing checks not already ruled valid. */
const disputable = (open, checkFail, st) => { const cs = checkState(st); return [...ids(open).filter((id) => !st.ruledValid.has(id)), ...checkFail.filter((c) => !cs.checkRuledValid.has(c.command)).map((c) => c.id)]; };

/**
 * One thin lane (#6766 slice 2): tester and builder in parallel, the keep filter on base, then the probe loop on the builder's
 * tree until the stuck detector stops it. Every effect is injected (no I/O here):
 *   ev(rec); tester() -> {manifest, code: {id: text}, costUsd?, ms?}; build() -> the first builder session;
 *   afterBuild() -> {ok, reason?} (the builder committed a fixed result); runProbes({where: "base"|"head", entries}) -> {id: {rc, output, timedOut?, envUnrunnable?}};
 *   runChecks() -> {ran, failing: [{command, rc, output}]} (declared checks, base-red already excluded); resume(prompt) -> {text};
 *   checkpoint(); head() -> sha; dispose() (the base tree); testerModel.
 * Slice 3 (#6769), all optional: restore() -> a readThinArtifact result (a relaunched lane reuses the probes of the earlier run: the
 * tester and the base-tree run are skipped); adjudicate({probe, code, output, reason}) -> {ruling, reason}|null (see adjudicateDisputes);
 * persist(snapshot) posts the artifact (best effort, after the keep filter, after a ruling and at the end).
 * -> {fallback: reason|null, ...}. A fallback (no oracle, the builder left no fixed commit) means the caller runs today's gates;
 * a typed builder error (budget, deferral, usage limit) from either session is rethrown. Never throws for a tester failure alone.
 */
export async function runThinStep(ctx) {
  const ev = typeof ctx?.ev === "function" ? ctx.ev : () => {};
  ev({ event: "THIN_START", tester_model: ctx.testerModel ?? null });
  let restored = null;
  try { restored = typeof ctx.restore === "function" ? await ctx.restore() : null; } catch { restored = null; }
  if (restored && !restored.probes?.length) restored = null;
  const [t, b] = await Promise.allSettled([restored ? Promise.resolve({ manifest: restored.probes, code: Object.fromEntries(restored.probes.map((p) => [p.id, p.code ?? ""])), restored: true }) : Promise.resolve().then(() => ctx.tester()), Promise.resolve().then(() => ctx.build())]);
  try {
    if (b.status === "rejected") throw b.reason;
    let testerError = null;
    if (t.status === "rejected") { if (isTypedBuilderError(t.reason)) throw t.reason; testerError = String(t.reason?.message ?? t.reason).slice(0, 200); }
    const tv = t.status === "fulfilled" && t.value ? t.value : {};
    const manifest = parseManifest(tv.manifest), code = tv.code && typeof tv.code === "object" ? tv.code : {};
    ev({ event: "THIN_TESTER", probes: manifest.length, cost_usd: Number.isFinite(tv.costUsd) ? tv.costUsd : 0, ms: Number.isFinite(tv.ms) ? tv.ms : 0, ...(restored ? { restored: true } : {}), ...(testerError ? { error: testerError } : {}) });
    const built = await ctx.afterBuild();
    if (!built?.ok) return { fallback: built?.reason ?? "no_commit", tester: tv };
    let kf;
    if (restored) { // the earlier run's keep filter result: a probe that failed on that base tree is still the oracle
      const have = new Set(manifest.map((m) => m.id));
      const kept0 = restored.kept.filter((id) => have.has(id));
      kf = { kept: kept0, dropped: { ...restored.dropped }, noOracle: kept0.length === 0 };
    } else {
      const baseRes = manifest.length ? await ctx.runProbes({ where: "base", entries: manifest }) : {};
      kf = keepRedOnBase({ manifest, results: baseRes });
    }
    ev({ event: "THIN_PROBES_FILTERED", written: manifest.length, kept: kf.kept, dropped: kf.dropped, ...(restored ? { restored: true } : {}) });
    const st = { kept: manifest.filter((m) => kf.kept.includes(m.id)).map((m) => ({ ...m, code: typeof code[m.id] === "string" ? code[m.id] : (m.code ?? "") })), dropped: { ...kf.dropped },
      rulings: { ...(restored?.rulings ?? {}) }, ruledValid: new Set(Object.entries(restored?.rulings ?? {}).filter(([, v]) => v === "valid").map(([k]) => k)), disputeLog: { ...(restored?.disputes ?? {}) } };
    const snapshot = (extra = {}) => ({ manifest: manifest.map((m) => ({ ...m, code: typeof code[m.id] === "string" ? code[m.id] : (m.code ?? "") })), code, kept: st.kept.map((m) => m.id), dropped: st.dropped, disputes: st.disputeLog, rulings: st.rulings, ...extra });
    const persist = async (extra) => { try { await ctx.persist?.(snapshot(extra)); } catch { /* the artifact is best effort: the lane never fails for a comment */ } };
    if (!restored && manifest.length) await persist();
    if (kf.noOracle) {
      const reason = testerError ? "tester_error" : typeof tv.note === "string" && tv.note ? tv.note : manifest.length ? "none_failed_on_base" : "no_probes";
      ev({ event: "THIN_NO_ORACLE", reason, dropped: kf.dropped });
      return { fallback: "no_oracle", reason, dropped: kf.dropped, tester: tv };
    }
    const kept = st.kept; // mutated in place by an `invalid` ruling: the merge gate reads the same array
    const det = makeStuckDetector(), disputes = {};
    let round = 0, stop = null, passed = 0, probeFail = [], checkFail = [], pr = {}, unruled = [];
    for (;;) {
      round++;
      pr = await ctx.runProbes({ where: "head", entries: kept });
      probeFail = kept.filter((m) => pr[m.id]?.rc !== 0);
      const ck = await ctx.runChecks();
      checkFail = chargeChecks(st, (ck?.failing ?? []).map((c) => ({ command: c.command, rc: c.rc, output: c.output })));
      passed = kept.length - probeFail.length + Math.max(0, (Number(ck?.ran) || 0) - checkFail.length);
      const failing = [...ids(probeFail), ...ids(checkFail)];
      ev({ event: "THIN_ROUND", round, passed, failing, disputed: Object.keys(disputes) });
      const g = det.gate({ passed, failing, disputed: Object.keys(disputes) });
      if (g.stop) { stop = g.reason; break; }
      const open = probeFail.filter((m) => !disputes[m.id]), openChecks = checkFail.filter((c) => !disputes[c.id]);
      const prompt = failFeedback(open, openChecks, pr, st.ruledValid, st);
      const before = await ctx.head();
      const rr = await ctx.resume(prompt);
      await ctx.checkpoint();
      const after = await ctx.head();
      const fresh = parseDisputes(rr?.text, disputable(open, openChecks, st));
      const adj = await adjudicateDisputes(ctx, st, fresh, pr, openChecks);
      Object.assign(disputes, adj.standing);
      if (adj.invalid.length || adj.valid.length) await persist();
      ev({ event: "THIN_RESUME", round, committed: after !== before, new_disputes: Object.keys(fresh) });
      if (adj.unruled.length) { unruled = adj.unruled; stop = "no_ruling"; break; }
      const br = det.builderRound({ committed: after !== before, disputes: fresh });
      if (br.stop) { stop = br.reason; break; }
    }
    ev({ event: "THIN_STOP", reason: stop, rounds: round, passed, failing: [...ids(probeFail), ...ids(checkFail)], failing_kind: failingKind(probeFail, checkFail), disputed: Object.keys(disputes) });
    await persist({ rounds: round, stop });
    return { fallback: null, stop, rounds: round, kept, probeFail, checkFail, disputes, probeResults: pr, tester: tv, unruled, probeState: st };
  } finally { try { await ctx.dispose?.(); } catch { /* the base tree is scratch */ } }
}

/**
 * The merge-time probe gate (#6769): the kept probes and the declared checks run on the head that is about to merge, and a red one goes
 * back to the SAME builder session, still under a stuck detector (`det`, a makeStuckDetector the caller keeps across calls). Effects:
 *   recheck() -> {probeFail: [kept entries], checkFail: [{id, command, rc, output}], passed, results: {id: {rc, output}}}
 *   resume(prompt) -> {text}; checkpoint(); head() -> sha; ev(rec); adjudicate (see adjudicateDisputes); persist(extra) best effort.
 * -> {status: "green"} | {status: "fixed", head} (the builder committed: the caller pushes and waits for CI again, then calls again)
 *    | {status: "red", stop, failing} (stuck: needs-human thin.probe_red) | {status: "no_ruling", unruled} (needs-human thin.disputed).
 * `st` is runThinStep's `probeState`.
 */
export async function runThinGate(ctx, st, det) {
  const ev = typeof ctx?.ev === "function" ? ctx.ev : () => {};
  const disputes = {};
  for (;;) {
    const r0 = await ctx.recheck();
    const r = { ...r0, checkFail: chargeChecks(st, r0.checkFail ?? []) }; // #6933: a check ruled unrelated stays excused at the merge gate
    const failing = [...ids(r.probeFail), ...ids(r.checkFail)];
    if (!failing.length) return { status: "green" };
    const g = det.gate({ passed: r.passed, failing, disputed: Object.keys(disputes) });
    if (g.stop) return { status: "red", stop: g.reason, failing, failing_kind: failingKind(r.probeFail, r.checkFail), probeFail: r.probeFail, checkFail: r.checkFail };
    const open = r.probeFail.filter((m) => !disputes[m.id]), openChecks = r.checkFail.filter((c) => !disputes[c.id]);
    const before = await ctx.head();
    const rr = await ctx.resume(failFeedback(open, openChecks, r.results ?? {}, st.ruledValid, st));
    await ctx.checkpoint();
    const after = await ctx.head();
    const fresh = parseDisputes(rr?.text, disputable(open, openChecks, st));
    const adj = await adjudicateDisputes(ctx, st, fresh, r.results ?? {}, openChecks);
    Object.assign(disputes, adj.standing);
    if (adj.invalid.length || adj.valid.length) { try { await ctx.persist?.(); } catch { /* best effort */ } }
    ev({ event: "THIN_GATE_RESUME", committed: after !== before, new_disputes: Object.keys(fresh), failing });
    if (adj.unruled.length) return { status: "no_ruling", unruled: adj.unruled };
    if (after !== before) return { status: "fixed", head: after };
    const br = det.builderRound({ committed: false, disputes: fresh });
    if (br.stop) return { status: "red", stop: br.reason, failing, failing_kind: failingKind(r.probeFail, r.checkFail), probeFail: r.probeFail, checkFail: r.checkFail };
  }
}
