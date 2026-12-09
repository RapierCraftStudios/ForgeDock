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

export const LANE_MODES = Object.freeze(["current", "thin"]);
export const THIN_PROBES_MARKER = "FORGE:THIN_PROBES";
export const DEFAULT_PROBE_TIMEOUT_S = 300; // the precheck timeout (DEFAULT_PRECHECK_TIMEOUT_SECONDS): a runaway guard for one probe, not a quality bar
export const PROBE_TIMEOUT_REASON = "per-probe runaway guard: a probe that never returns would hold the lane; it defaults to the precheck timeout";
/** Why a probe is dropped by the keep filter. A probe is kept only when it fails (assertion, rc 1) on the base tree. */
export const DROP_REASONS = Object.freeze(["passes_on_base", "timeout", "harness_error", "missing", "tester_reported_error", "env_unrunnable"]);
export const STOP_REASONS = Object.freeze(["all_pass", "all_disputed", "no_new_best", "no_commit_no_dispute"]);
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

/** The decoded THIN_PROBES artifact: {probes, kept, dropped, disputes, rulings, base}, or null when `text` carries no artifact. */
export function parseThinArtifact(text) {
  const s = String(text ?? "");
  if (!s.includes(THIN_PROBES_MARKER)) return null;
  const m = /```json\n([\s\S]*?)\n```/.exec(s.slice(s.indexOf(THIN_PROBES_MARKER)));
  if (!m) return null;
  try {
    const j = JSON.parse(m[1]);
    if (!j || typeof j !== "object") return null;
    return {
      base: str(j.base), probes: (Array.isArray(j.probes) ? j.probes : []).map(entryOf).filter(Boolean),
      kept: Array.isArray(j.kept) ? j.kept.map(String) : [], dropped: j.dropped && typeof j.dropped === "object" ? { ...j.dropped } : {},
      disputes: j.disputes && typeof j.disputes === "object" ? { ...j.disputes } : {}, rulings: j.rulings && typeof j.rulings === "object" ? { ...j.rulings } : {},
    };
  } catch { return null; }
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
export function adjudicatePrompt({ issueText, probe, code, output = "", reason = "" } = {}) {
  const c = String(code ?? ""), o = String(output ?? "");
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

Reply with exactly one line: \`RULING <valid|invalid>: <one-sentence reason>\``;
}

/** The adjudicator's verdict: {ruling: "valid"|"invalid"|null, reason}. No parsable ruling is null (the lane ends needs-human). The last RULING line wins. */
export function parseRuling(text) {
  let out = { ruling: null, reason: "" };
  for (const m of String(text ?? "").matchAll(/^\s*RULING\s+(valid|invalid)\b\s*:?\s*(.*)$/gim)) out = { ruling: m[1].toLowerCase(), reason: m[2].trim() };
  return out;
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

/** deriveLightContract plus one validate row per kept probe command (after the builder's own). {probes: [{id, command}]}. */
export function thinContract({ probes = [], ...light } = {}) {
  const c = deriveLightContract(light);
  const have = new Set(c.validate.map((v) => v.command));
  const extra = (Array.isArray(probes) ? probes : []).map((p) => String(p?.command ?? "").trim()).filter((cmd) => cmd && !have.has(cmd));
  return { ...c, validate: [...c.validate.map((v) => v.command), ...new Set(extra)].map((command, i) => ({ id: `V${i + 1}`, command })) };
}

/** JSON that is safe inside a markdown fence and an HTML comment body: backticks and angle brackets become \u escapes. */
const safeJson = (v) => JSON.stringify(v, null, 1).replace(/`/g, "\\u0060").replace(/</g, "\\u003c").replace(/>/g, "\\u003e");

/**
 * The FORGE:THIN_PROBES comment: a run artifact, rebuildable from GitHub, never committed to the target repo. Carries every probe
 * (manifest entry plus its code), the kept ids, the dropped ids with reasons, disputes and rulings. parseManifest /
 * parseThinArtifact read it back.
 */
export function renderThinArtifact({ base = "", manifest = [], code = {}, kept = [], dropped = {}, disputes = {}, rulings = {} } = {}) {
  const probes = parseManifest(manifest).map((m) => ({ ...m, code: typeof code?.[m.id] === "string" ? code[m.id] : (m.code ?? "") }));
  const body = safeJson({ base: String(base ?? ""), probes, kept: kept.map(String), dropped, disputes, rulings });
  const lines = probes.map((p) => `- ${p.id}: ${p.checks || p.file}: ${kept.includes(p.id) ? "kept" : `dropped (${dropped[p.id] ?? "unknown"})`}${disputes[p.id] ? `, disputed${rulings[p.id] ? ` (ruled ${rulings[p.id]})` : ""}` : ""}`.replace(/[<>`]/g, " "));
  return `<!-- ${THIN_PROBES_MARKER} v1 -->\n## Thin-path acceptance probes\nIndependent probes written from the issue text and the base tree only. A run artifact: not committed to the repository.\n${lines.join("\n")}\n\n\`\`\`json\n${body}\n\`\`\`\n`;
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
 * One thin lane (#6766 slice 2): tester and builder in parallel, the keep filter on base, then the probe loop on the builder's
 * tree until the stuck detector stops it. Every effect is injected (no I/O here):
 *   ev(rec); tester() -> {manifest, code: {id: text}, costUsd?, ms?}; build() -> the first builder session;
 *   afterBuild() -> {ok, reason?} (the builder committed a fixed result); runProbes({where: "base"|"head", entries}) -> {id: {rc, output, timedOut?, envUnrunnable?}};
 *   runChecks() -> {ran, failing: [{command, rc, output}]} (declared checks, base-red already excluded); resume(prompt) -> {text};
 *   checkpoint(); head() -> sha; dispose() (the base tree); testerModel.
 * -> {fallback: reason|null, ...}. A fallback (no oracle, the builder left no fixed commit) means the caller runs today's gates;
 * a typed builder error (budget, deferral, usage limit) from either session is rethrown. Never throws for a tester failure alone.
 */
export async function runThinStep(ctx) {
  const ev = typeof ctx?.ev === "function" ? ctx.ev : () => {};
  ev({ event: "THIN_START", tester_model: ctx.testerModel ?? null });
  const [t, b] = await Promise.allSettled([Promise.resolve().then(() => ctx.tester()), Promise.resolve().then(() => ctx.build())]);
  try {
    if (b.status === "rejected") throw b.reason;
    let testerError = null;
    if (t.status === "rejected") { if (isTypedBuilderError(t.reason)) throw t.reason; testerError = String(t.reason?.message ?? t.reason).slice(0, 200); }
    const tv = t.status === "fulfilled" && t.value ? t.value : {};
    const manifest = parseManifest(tv.manifest), code = tv.code && typeof tv.code === "object" ? tv.code : {};
    ev({ event: "THIN_TESTER", probes: manifest.length, cost_usd: Number.isFinite(tv.costUsd) ? tv.costUsd : 0, ms: Number.isFinite(tv.ms) ? tv.ms : 0, ...(testerError ? { error: testerError } : {}) });
    const built = await ctx.afterBuild();
    if (!built?.ok) return { fallback: built?.reason ?? "no_commit", tester: tv };
    const baseRes = manifest.length ? await ctx.runProbes({ where: "base", entries: manifest }) : {};
    const kf = keepRedOnBase({ manifest, results: baseRes });
    ev({ event: "THIN_PROBES_FILTERED", written: manifest.length, kept: kf.kept, dropped: kf.dropped });
    if (kf.noOracle) {
      const reason = testerError ? "tester_error" : typeof tv.note === "string" && tv.note ? tv.note : manifest.length ? "none_failed_on_base" : "no_probes";
      ev({ event: "THIN_NO_ORACLE", reason, dropped: kf.dropped });
      return { fallback: "no_oracle", reason, dropped: kf.dropped, tester: tv };
    }
    const kept = manifest.filter((m) => kf.kept.includes(m.id)).map((m) => ({ ...m, code: typeof code[m.id] === "string" ? code[m.id] : (m.code ?? "") }));
    const det = makeStuckDetector(), disputes = {};
    let round = 0, stop = null, passed = 0, probeFail = [], checkFail = [], pr = {};
    for (;;) {
      round++;
      pr = await ctx.runProbes({ where: "head", entries: kept });
      probeFail = kept.filter((m) => pr[m.id]?.rc !== 0);
      const ck = await ctx.runChecks();
      checkFail = (ck?.failing ?? []).map((c, i) => ({ id: `check${i + 1}`, command: c.command, rc: c.rc, output: c.output }));
      passed = kept.length - probeFail.length + Math.max(0, (Number(ck?.ran) || 0) - checkFail.length);
      const failing = [...ids(probeFail), ...ids(checkFail)];
      ev({ event: "THIN_ROUND", round, passed, failing, disputed: Object.keys(disputes) });
      const g = det.gate({ passed, failing, disputed: Object.keys(disputes) });
      if (g.stop) { stop = g.reason; break; }
      const open = probeFail.filter((m) => !disputes[m.id]);
      const prompt = feedbackPrompt({ failing: [
        ...open.map((m) => ({ id: m.id, checks: m.checks, code: m.code, rc: pr[m.id]?.rc, output: pr[m.id]?.output })),
        ...checkFail.map((c) => ({ id: c.id, checks: "a check the repo declares", code: c.command, rc: c.rc, output: c.output })),
      ] });
      const before = await ctx.head();
      const rr = await ctx.resume(prompt);
      await ctx.checkpoint();
      const after = await ctx.head();
      const fresh = parseDisputes(rr?.text, ids(open));
      Object.assign(disputes, fresh);
      ev({ event: "THIN_RESUME", round, committed: after !== before, new_disputes: Object.keys(fresh) });
      const br = det.builderRound({ committed: after !== before, disputes: fresh });
      if (br.stop) { stop = br.reason; break; }
    }
    ev({ event: "THIN_STOP", reason: stop, rounds: round, passed, failing: [...ids(probeFail), ...ids(checkFail)], disputed: Object.keys(disputes) });
    return { fallback: null, stop, rounds: round, kept, probeFail, checkFail, disputes, probeResults: pr, tester: tv };
  } finally { try { await ctx.dispose?.(); } catch { /* the base tree is scratch */ } }
}
