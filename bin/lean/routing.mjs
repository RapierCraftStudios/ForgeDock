// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Builder model routing (#4394). The build runs on a mid-tier model when the frozen contract is small or touches only
 * docs, config and tests, and on the top model (the configured builder model, else the CLI default) when it is large or
 * hits a risk path (the built-in risk words or forge.yaml review.risk_paths). The route is computed once from the
 * contract's deliverable paths; a failed validate round on the mid tier escalates the lane to the top model.
 * Pure: no I/O, no model call. Repo-agnostic: paths are classified by extension and directory names only.
 */
import { createHash } from "node:crypto";
import { parseAutoBounds } from "./abscale.mjs";
import { parseContextual } from "./contextual.mjs";
import { riskClassOf, riskPathHits } from "./review-trigger.mjs";

export const ROUTING_MODES = Object.freeze(["on", "off"]);
/** #6207: `engine.builder_model_tier`. auto = the size/risk routing below (default); mid/top pin the tier (risk classes stay top) so an A/B can compare them. */
export const BUILDER_TIERS = Object.freeze(["auto", "mid", "top"]);
export const DEFAULT_MID_MODEL = "claude-sonnet-5-5";
/** Deliverables of at most this many non-test files make a small change. */
export const SMALL_MAX_FILES = 2;
/** Fix-round triggers that are validate rounds: a failure on the mid tier escalates the lane to the top model. */
export const ESCALATE_TRIGGERS = Object.freeze(["precheck", "ci_red", "merge_ci"]);

const MODEL_RE = /^[A-Za-z0-9._:[\]-]+$/;

/** {mode, midModel, tier, largeAb, largeAbAuto?}: an unknown mode is on, an invalid model id falls back to the default mid model, an unknown tier is auto, an out-of-range or non-numeric largeAb is 0 (off). */
export function parseBuilderRouting({ mode, midModel, tier, largeAb, largeAbMin, largeAbMax, largeAbStart, contextualMode, contextualFloor, contextualMinSample, contextualHalfLifeDays } = {}) {
  const m = String(mode ?? "").trim().toLowerCase();
  const id = String(midModel ?? "").trim();
  const t = String(tier ?? "").trim().toLowerCase();
  const auto = String(largeAb ?? "").trim().toLowerCase() === "auto";
  const contextual = String(largeAb ?? "").trim().toLowerCase() === "contextual"; // #6423: opt-in contextual bandit; the share is per lane, so largeAb stays 0 here
  const ab = auto || contextual || String(largeAb ?? "").trim() === "" ? 0 : Number(largeAb);
  // `auto`: largeAbAuto holds the bounds; the engine resolves the live share per repo (abscale.mjs) and passes it as a numeric largeAb
  return { mode: ROUTING_MODES.includes(m) ? m : "on", midModel: MODEL_RE.test(id) ? id : DEFAULT_MID_MODEL, tier: BUILDER_TIERS.includes(t) ? t : "auto", largeAb: Number.isFinite(ab) && ab > 0 ? Math.min(1, ab) : 0, ...(auto ? { largeAbAuto: parseAutoBounds({ min: largeAbMin, max: largeAbMax, start: largeAbStart }) } : {}), ...(contextual ? { largeAbContextual: parseContextual({ mode: contextualMode, floor: contextualFloor, minSample: contextualMinSample, halfLifeDays: contextualHalfLifeDays }) } : {}) };
}

/**
 * `engine.builder_routing.large_ab`: the share (0..1) of large non-risk lanes routed to the mid tier. Deterministic per
 * seed (repo#issue): the first 4 bytes of its sha256 as a fraction of 2^32 fall below the share. Same seed, same arm.
 */
export function inLargeAb(seed, share) {
  if (!(share > 0) || !seed) return false;
  return createHash("sha256").update(String(seed)).digest().readUInt32BE(0) / 2 ** 32 < share;
}

/** #6207: the tier of a class under the configured pin; `auto` is the default routing (`dflt`). A pinned mid never takes a risk lane. */
function pinnedTier(c, cls, dflt) {
  if (c.tier === "top") return "top";
  if (c.tier === "mid") return cls === "risk" ? "top" : "mid";
  return dflt;
}

const LOCKFILE_RE = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Cargo\.lock|poetry\.lock|uv\.lock|Pipfile\.lock|Gemfile\.lock|composer\.lock|go\.sum|[^/]*\.lock)$/i;
const TEST_FILE_RE = /(\.(test|spec)\.[A-Za-z0-9]+$)|(_test\.(go|py|rb|exs?)$)|((^|\/)test_[^/]+\.py$)|(_spec\.rb$)|(Tests?\.(java|kt|cs|swift)$)/;
const TEST_DIR_RE = /(^|\/)(tests?|__tests__|spec|specs|fixtures|__snapshots__)\//i;
const DOCS_EXT_RE = /\.(md|mdx|markdown|rst|txt|adoc)$/i;
const DOCS_DIR_RE = /(^|\/)(docs?|devdocs)\//i;
const CONFIG_EXT_RE = /\.(json|jsonc|ya?ml|toml|ini|cfg|conf|properties|editorconfig)$/i;
const DOTFILE_RE = /(^|\/)\.[^/]+$/;
const ENV_EXAMPLE_RE = /(^|\/)\.env\.(example|sample|template)$/i;

/** 'test' | 'docs' | 'config' | 'code' for one repo-relative path. Lockfiles are code (they change what runs). */
export function classifyPath(p) {
  const s = String(p ?? "").trim().replace(/^\.\//, "");
  if (LOCKFILE_RE.test(s)) return "code";
  if (TEST_FILE_RE.test(s) || TEST_DIR_RE.test(s)) return "test";
  if (DOCS_EXT_RE.test(s) || DOCS_DIR_RE.test(s)) return "docs";
  if (ENV_EXAMPLE_RE.test(s) || CONFIG_EXT_RE.test(s) || DOTFILE_RE.test(s)) return "config";
  return "code";
}

/** Deliverable paths of a frozen contract (trimmed, unique, in order). */
export function deliverablePaths(contract) {
  const ds = Array.isArray(contract?.deliverables) ? contract.deliverables : [];
  return [...new Set(ds.map((d) => String(d?.path ?? "").trim()).filter(Boolean))];
}

/** True when a failed `trigger` round on the mid tier escalates the lane (once). */
export function shouldEscalate(route, escalated, trigger) {
  return route?.tier === "mid" && !escalated && ESCALATE_TRIGGERS.includes(trigger);
}

/** `size:L` / `size/L` labels mark a large issue before any contract exists (the same label budget.mjs laneSize reads). */
const LARGE_LABEL_RE = /^size[:/]\s*L$/i;
/** Risk words too common in issue prose to flag a title on their own (model sessions, context tokens); paths still count them. */
const TITLE_NOISY = new Set(["session", "sessions", "token", "tokens"]);
const titleRisk = (title) => String(title ?? "").split(/\s+/).map((w) => (TITLE_NOISY.has(w.toLowerCase().replace(/[^a-z]/g, "")) ? null : riskClassOf(w))).find(Boolean) ?? null;
const labelNames = (labels) => (Array.isArray(labels) ? labels : []).map((l) => String(l?.name ?? l ?? "").trim()).filter(Boolean);

/**
 * #5810: the provisional route of the pre-contract sessions (investigation, plan, contract, light build), from the
 * signals known before any contract: the issue title and labels, the file paths the issue names, and whether an earlier
 * attempt exists. Same classes and tiers as routeBuilder plus `unscoped` (no named file, no risk or size signal: mid).
 * Top tier: a risk word in the title (bar session/token), a label or a named path (or a declared review.risk_paths hit), a `size:L` label,
 * more than SMALL_MAX_FILES named non-test code files, or a prior attempt (resume, salvage, recovery). `reason` says why.
 */
export function provisionalRoute({ title = "", labels = [], namedFiles = [], prior = false, riskPaths = [], cfg = {}, topModel = null } = {}) {
  const c = parseBuilderRouting(cfg);
  const paths = [...new Set((Array.isArray(namedFiles) ? namedFiles : []).map((p) => String(p ?? "").trim()).filter(Boolean))];
  const names = labelNames(labels);
  const declared = new Set(riskPathHits(paths, riskPaths));
  const risk = [
    ...(titleRisk(title) ? [`title:${titleRisk(title)}`] : []),
    ...names.filter((l) => riskClassOf(l)).map((l) => `label:${l}`),
    ...paths.filter((p) => riskClassOf(p) || declared.has(p)),
  ];
  const kinds = paths.map(classifyPath);
  const [cls, reason] = risk.length ? ["risk", "risk signal in the issue"]
    : names.some((l) => LARGE_LABEL_RE.test(l)) ? ["large", "size:L label"]
      : kinds.filter((k) => k !== "test").length > SMALL_MAX_FILES && kinds.some((k) => k === "code") ? ["large", `${paths.length} named files`]
        : prior ? ["large", "prior attempt"]
          : !paths.length ? ["unscoped", "no named files, no risk or size signal"]
            : kinds.every((k) => k !== "code") ? ["docs-config-test", "named files are docs, config or tests"] : ["small", "few named code files"];
  const tier = pinnedTier(c, cls, c.mode === "on" && !["risk", "large"].includes(cls) ? "mid" : "top");
  return { mode: c.mode, class: cls, tier, model: tier === "mid" ? c.midModel : topModel, risk, reason: c.tier !== "auto" ? `builder_model_tier ${c.tier}${cls === "risk" ? " (risk stays top)" : ""}` : c.mode === "on" ? reason : "routing off" };
}

/**
 * The route of one lane: {class, tier, model, risk, arm?}. class: risk | docs-config-test | small | large | unknown; tier: mid | top.
 * `unknown` = the contract has no deliverable paths (not yet frozen, or empty): never "large". Its tier comes from the issue
 * (`issue` = {title, labels, namedFiles, prior}, the provisionalRoute signals; a risk signal or size:L stays top, else mid), and a
 * frozen contract with real paths replaces it. `arm` (mid | top) is set only for a large non-risk lane when `cfg.largeAb` > 0:
 * a deterministic share (by `seed`) is routed to mid, the rest stay top, so the scorecard can compare them.
 * `topModel` null means the CLI default. Mode off keeps every lane on the top model but still reports its class.
 */
export function routeBuilder({ contract = null, riskPaths = [], cfg = {}, topModel = null, issue = null, seed = null } = {}) {
  const c = parseBuilderRouting(cfg);
  const paths = deliverablePaths(contract);
  const declared = new Set(riskPathHits(paths, riskPaths));
  const risk = paths.filter((p) => riskClassOf(p) || declared.has(p));
  const kinds = paths.map(classifyPath);
  if (!paths.length) {
    const pre = provisionalRoute({ ...(issue ?? {}), riskPaths, cfg, topModel });
    const unk = pre.class === "risk" ? "risk" : "unknown";
    return { mode: c.mode, class: unk, tier: pre.tier, model: pre.model, risk: pre.risk };
  }
  const cls = risk.length ? "risk"
      : kinds.every((k) => k !== "code") ? "docs-config-test"
        : kinds.filter((k) => k !== "test").length <= SMALL_MAX_FILES ? "small" : "large";
  const ab = c.mode === "on" && c.tier === "auto" && cls === "large" && c.largeAb > 0 ? (inLargeAb(seed, c.largeAb) ? "mid" : "top") : null;
  const tier = ab ?? pinnedTier(c, cls, c.mode === "on" && (cls === "docs-config-test" || cls === "small") ? "mid" : "top");
  return { mode: c.mode, class: cls, tier, model: tier === "mid" ? c.midModel : topModel, risk, ...(ab ? { arm: ab } : {}) };
}

/**
 * #5810: the post-contract route, floored by the provisional one: a risk signal the issue carried keeps the build on the
 * top tier even when the contract's paths look safe (never a silent downgrade below risk policy). Any other contract
 * route stands; `change` records upgrade / downgrade / same against the provisional tier.
 */
export function floorRoute(route, pre, topModel = null) {
  if (!route) return route;
  const floored = pre?.class === "risk" && route.tier === "mid";
  const r = floored ? { ...route, class: "risk", tier: "top", model: topModel, risk: [...new Set([...(route.risk ?? []), ...(pre.risk ?? [])])], floor: "pre_route_risk" } : route;
  if (!pre) return r;
  const change = pre.tier === r.tier ? "same" : r.tier === "top" ? "upgrade" : "downgrade";
  return { ...r, pre: { class: pre.class, tier: pre.tier }, change };
}
