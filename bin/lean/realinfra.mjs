// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// #6494: deterministic real-infra evidence gate (shadow). Deliverable classes that touch a seam with the real database, worker or
// router need a validate that runs against a #5450 sandbox; a runtime-verb requirement proven only by fake tests is `unverified`.
// Pure, no model call. Exit date for shadow mode: see devdocs/modules/lean.md.

/** Deliverable path -> seam class. Test files never count. */
const CLASS_RES = [
  ["migration", /(?:^|\/)(?:migrations?|alembic\/versions|db\/migrate)\/|\.sql$/i],
  ["model", /(?:^|\/)(?:models?|orm|entities)(?:\/|\.[a-z]+$)|(?:^|\/)models?_?[a-z]*\.(?:py|ts|js|mjs)$/i],
  ["queue", /(?:^|\/)(?:queues?|workers?|consumers?|jobs?|tasks?)(?:\/|\.[a-z]+$)|(?:^|\/)[a-z_-]*(?:queue|worker|consumer)[a-z_-]*\.(?:py|ts|js|mjs)$/i],
  ["route", /(?:^|\/)(?:routers?|routes?)(?:\/|\.[a-z]+$)|(?:^|\/)[a-z_-]*(?:router|routes)\.(?:py|ts|js|mjs)$/i],
];
const TEST_RE = /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[a-z]+$|(?:^|\/)test_[^/]*$|_test\.[a-z]+$/i;

/** The seam classes (deduped, ordered) that `paths` touch. */
export function realInfraClasses(paths) {
  const hit = new Set();
  for (const p of paths ?? []) {
    const f = String(p ?? "");
    if (!f || TEST_RE.test(f)) continue;
    for (const [name, re] of CLASS_RES) if (re.test(f)) hit.add(name);
  }
  return CLASS_RES.map(([n]) => n).filter((n) => hit.has(n));
}

const envNames = (v) => (Array.isArray(v?.env) ? v.env : typeof v?.env === "string" ? v.env.split(",") : []).map((n) => String(n).trim()).filter(Boolean);
/** True when a validate row declares sandbox `env` names (optionally only among `known`). */
export const sandboxValidate = (v, known = null) => envNames(v).some((n) => !known || known.includes(n));

/** Freeze-time advisory: seam deliverables with no sandbox validate row. [] when fine. */
export function realInfraAdvisories(contract) {
  const classes = realInfraClasses((contract?.deliverables ?? []).map((d) => d?.path));
  if (!classes.length || (contract?.validate ?? []).some((v) => sandboxValidate(v))) return [];
  return [`deliverables touch ${classes.join("/")} but no validate row runs on a test sandbox; add one with env: [<sandbox>] that applies migrations and exercises the real service path (#5450, #6494)`];
}

const RUNTIME_VERB_RE = /\b(?:executes?|fires?|resumes?|runs?|dispatch(?:es)?|enqueues?|consumes?|schedules?|triggers?|inserts?|persists?)\b/i;
/** A requirement quote that asserts runtime behaviour. Negative: "runs" inside a code span or a file name is not a claim. */
export const runtimeVerb = (quote) => RUNTIME_VERB_RE.test(String(quote ?? "").replace(/`[^`]*`/g, ""));

/**
 * Deliver rows whose runtime-verb requirement is backed only by fake tests: every V-ref in `validated_by` names a faked path and none runs on a sandbox.
 * `faked` is the validate-command paths carrying fake/mock markers (e2e.fakedPaths). Returns [{id, detail}].
 */
export function fakeOnlyRuntimeRows(contract, rows, faked = [], sandboxes = []) {
  const out = [];
  for (const r of contract?.requirements ?? []) {
    if (r?.disposition !== "deliver" || !runtimeVerb(r.quote)) continue;
    const by = String((rows ?? []).find((x) => x?.id === r.id)?.validated_by ?? "");
    const refs = (contract.validate ?? []).filter((v) => v?.id && new RegExp(`(?:^|[^A-Za-z0-9_])${v.id}(?![A-Za-z0-9_])`).test(by));
    if (!refs.length) continue;
    const fake = (v) => !sandboxValidate(v, sandboxes) && faked.some((p) => String(v.command ?? "").includes(p));
    if (refs.every(fake)) out.push({ id: r.id, detail: `${r.id} asserts runtime behaviour but ${refs.map((v) => v.id).join(", ")} runs only fake or mocked tests (${faked.slice(0, 3).join(", ")}); run it against the real DB/worker (a validate with env: [<sandbox>], #5450)` });
  }
  return out;
}

/**
 * #6494 R1: the mandatory real-infra V-row. When seam deliverables have no sandbox validate and a #5450 sandbox is configured, append a
 * row that reruns the contract's own first validate command against it (`env: [<sandbox>]`). Returns the contract unchanged when
 * nothing is needed or no sandbox is configured (the advisory then stays the only signal).
 */
export function addRealInfraRow(contract, sandboxes = []) {
  if (!realInfraAdvisories(contract).length || !sandboxes.length) return contract;
  const base = (contract.validate ?? []).find((v) => v?.command);
  if (!base) return contract;
  const used = new Set((contract.validate ?? []).map((v) => v?.id));
  let id = "VRI"; for (let i = 2; used.has(id); i++) id = `VRI${i}`;
  return { ...contract, validate: [...contract.validate, { id, command: base.command, env: [sandboxes[0]], real_infra: true }] };
}
