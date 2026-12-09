// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * #6721: the invariant checker. validateWorkflow(workflow, ctx) is pure and runs before a workflow does, so a model-proposed workflow can
 * never pick a lighter path past verification. Returns {ok, violations:[{invariant, step, message}]}.
 * ctx: {issueKind: "issue"|"epic"|"tracker" (default "issue"), registry (default FLOW_STEPS), roots (default ROOT_ARTIFACTS)}.
 * Invariants: independent-verify, green-check-before-merge, no-build-on-tracker, owner-gate, recorded. Structure: structure.
 */
import { FLOW_STEPS, ROOT_ARTIFACTS } from "./steps.mjs";

export const INVARIANTS = Object.freeze(["independent-verify", "green-check-before-merge", "no-build-on-tracker", "owner-gate", "recorded"]);

export function validateWorkflow(workflow, ctx = {}) {
  const registry = ctx.registry ?? FLOW_STEPS, roots = ctx.roots ?? ROOT_ARTIFACTS, issueKind = ctx.issueKind ?? "issue";
  const violations = [];
  const bad = (invariant, step, message) => violations.push({ invariant, step: step ?? null, message });
  const nodes = Array.isArray(workflow?.steps) ? workflow.steps : [];
  if (!nodes.length) { bad("structure", null, "workflow has no steps"); return { ok: false, violations }; }
  const byId = new Map();
  for (const nd of nodes) {
    if (byId.has(nd?.id)) bad("structure", nd.id, `duplicate step id ${nd.id}`);
    else byId.set(nd?.id, nd);
  }
  for (const nd of byId.values()) {
    if (!registry[nd.step]) bad("structure", nd.id, `unknown step ${nd.step}`);
    for (const d of nd.needs ?? []) if (!byId.has(d)) bad("structure", nd.id, `needs unknown step ${d}`);
  }
  if (violations.length) return { ok: false, violations };

  // Transitive ancestors; a cycle is found when a node is reached while on the stack.
  const anc = new Map(), onStack = new Set();
  let cyclic = false;
  const ancestors = (id) => {
    if (anc.has(id)) return anc.get(id);
    if (onStack.has(id)) { cyclic = true; return new Set(); }
    onStack.add(id);
    const set = new Set();
    for (const d of byId.get(id).needs ?? []) { set.add(d); for (const a of ancestors(d)) set.add(a); }
    onStack.delete(id);
    anc.set(id, set);
    return set;
  };
  for (const id of byId.keys()) ancestors(id);
  if (cyclic) { bad("structure", null, "workflow has a cycle"); return { ok: false, violations }; }

  const def = (id) => registry[byId.get(id).step];
  const eff = (id) => def(id).effects ?? {};
  const hasAncestor = (id, pred) => [...anc.get(id)].some((a) => pred(a));
  const descendants = (id) => [...byId.keys()].filter((o) => anc.get(o).has(id));

  for (const [id, nd] of byId) {
    const d = def(id);
    const available = new Set(roots);
    for (const a of anc.get(id)) for (const o of def(a).outputs ?? []) available.add(o);
    for (const input of d.inputs ?? []) if (!available.has(input)) bad("structure", id, `input ${input} is not produced by an upstream step`);

    const evidence = nd.evidence ?? d.evidence;
    if (typeof evidence !== "string" || !evidence.trim()) bad("recorded", id, "step names no register artifact that records it");

    const e = eff(id);
    if (e.changesCode) {
      const ok = descendants(id).some((v) => eff(v).verifies && eff(v).independent && def(v).actor !== d.actor);
      if (!ok) bad("independent-verify", id, "code change has no downstream verify step run by someone other than its builder");
    }
    if (e.merges && !hasAncestor(id, (a) => eff(a).checksGreen)) bad("green-check-before-merge", id, "merge has no upstream step asserting the required checks are green");
    if ((issueKind === "epic" || issueKind === "tracker") && (e.builds || e.changesCode)) bad("no-build-on-tracker", id, `a build step on ${issueKind} issues is not allowed`);
    if ((e.deploy || e.secrets || e.spend) && !hasAncestor(id, (a) => eff(a).ownerGate)) bad("owner-gate", id, "deploy, secrets or spend step has no upstream owner gate");
  }
  return { ok: violations.length === 0, violations };
}
