// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// #6713: acceptance probes. After CONTRACT_FROZEN a separate tester session, shown only the issue body, the frozen
// requirements and a repo map, writes one probe per deliver requirement. The builder gets the in-lane probes as a
// read-only target; `measurement` probes go to the post-release checklist and are never probed in-lane.
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

export const PROBES_MARKER = "FORGE:PROBES";
export const PROBES_FILE = ".forge-lean/probes.json";
export const PROBE_MODES = Object.freeze(["off", "shadow", "enforce"]);
export const PROBE_TIERS = Object.freeze(["in_process", "measurement"]);
export const TESTER_SYSTEM = "You are an independent acceptance tester. You see only the issue and the frozen requirements, never the builder's work. Reply with one JSON object and nothing else.";

/** forge.yaml `verify.probes`: off (default) | shadow | enforce. `verify.mode` stays local|ci|hybrid. */
export const parseProbesMode = (v) => { const m = String(v ?? "").trim().toLowerCase(); return PROBE_MODES.includes(m) ? m : "off"; };

/** The requirements a probe is owed for: every deliver row. */
export const probeTargets = (requirements) => (Array.isArray(requirements) ? requirements : []).filter((r) => r?.disposition === "deliver");

const txt = (v) => typeof v === "string" && v.trim() !== "";
/** Problems of a probe list against the frozen requirements; [] when valid (one probe per deliver requirement). */
export function validateProbes(probes, requirements) {
  const problems = [], list = Array.isArray(probes) ? probes : null;
  if (!list) return ["probes must be an array"];
  const want = new Set(probeTargets(requirements).map((r) => r.id)), seen = new Set();
  for (const [i, p] of list.entries()) {
    const at = `probe ${p?.requirement ?? i}`;
    if (!p || typeof p !== "object") { problems.push(`${at}: not an object`); continue; }
    if (!want.has(p.requirement)) problems.push(`${at}: requirement is not a deliver requirement of the contract`);
    else if (seen.has(p.requirement)) problems.push(`${at}: more than one probe for the requirement`);
    seen.add(p.requirement);
    if (!txt(p.action)) problems.push(`${at}: action must be a non-empty string (entry point or CLI command)`);
    if (!p.inputs || typeof p.inputs !== "object") problems.push(`${at}: inputs must be an object or array`);
    if (!txt(p.expected)) problems.push(`${at}: expected must be a non-empty string`);
    if (!PROBE_TIERS.includes(p.tier)) problems.push(`${at}: tier must be one of ${PROBE_TIERS.join("|")}`);
  }
  for (const id of want) if (!seen.has(id)) problems.push(`${id}: no probe`);
  return problems;
}

/** Tier routing: measurement probes go to the post-release checklist, everything else is probed in-lane. */
export const routeProbes = (probes) => ({
  inLane: (probes ?? []).filter((p) => p?.tier === "in_process"),
  postRelease: (probes ?? []).filter((p) => p?.tier === "measurement"),
});

export const probesText = (probes) => `${JSON.stringify(probes, null, 2)}\n`;
export const probesHash = (probes) => createHash("sha256").update(probesText(probes)).digest("hex").slice(0, 12);

/** The tester sees the issue body, the frozen requirements and a repo map: no plan, diff or builder files. */
export function testerPrompt({ issueBody = "", requirements = [], repoMap = "" } = {}) {
  const rows = probeTargets(requirements).map((r) => `- ${r.id}: ${r.quote ?? r.text ?? ""}`).join("\n");
  return `Write one acceptance probe for each requirement below.\n\n## Issue\n${issueBody}\n\n## Frozen requirements\n${rows}\n\n## Repo map\n${repoMap}\n\n`
    + `A probe is {"requirement":"R#","action":"<in-process entry point or CLI command>","inputs":{...},"expected":"<observation>","tier":"in_process|measurement"}. `
    + `Use tier "measurement" only for a criterion that can be measured on real traffic after release.\n`
    + `Reply with {"probes":[...]} only.`;
}

/** Extract the probe list from the tester's reply (a bare array or {"probes":[...]}, optionally fenced). */
export function parseTesterOutput(text) {
  const s = String(text ?? ""), m = s.match(/```(?:json)?\s*([\s\S]*?)```/), body = m ? m[1] : s;
  const starts = [], ends = [];
  for (let i = 0; i < body.length; i++) { if (body[i] === "{" || body[i] === "[") starts.push(i); else if (body[i] === "}" || body[i] === "]") ends.push(i); }
  for (const from of starts) {
    for (let k = ends.length - 1; k >= 0 && ends[k] > from; k--) {
      try { const j = JSON.parse(body.slice(from, ends[k] + 1)); return Array.isArray(j) ? j : Array.isArray(j?.probes) ? j.probes : null; } catch { /* shrink */ }
    }
  }
  return null;
}

/** The FORGE:PROBES annotation body. */
export const renderProbes = (probes, hash) => `<!-- ${PROBES_MARKER} ${hash} -->\n## Acceptance probes (${hash})\n\n\`\`\`json\n${probesText(probes)}\`\`\`\n`
  + `\nMeasurement probes are post-release checks and are not probed in-lane.\n`;

/** The builder prompt block: the in-lane probes are the target and are read-only. */
export const probesBuildBlock = (probes) => {
  const { inLane } = routeProbes(probes);
  return inLane.length ? `\n\nAcceptance probes (read-only; written by an independent tester, do not edit ${PROBES_FILE}): make each one observe its expected result.\n${JSON.stringify(inLane)}\n` : "";
};

/** Read-only check: problems when probes.json was changed from the frozen hash or appears in the lane's diff. */
export function probesEdited({ hash, current, changed = [] } = {}) {
  const out = [];
  if ((changed ?? []).some((f) => String(f) === PROBES_FILE)) out.push(`${PROBES_FILE} is in the lane's diff`);
  if (current == null) out.push(`${PROBES_FILE} was deleted`);
  else { let h = null; try { h = probesHash(JSON.parse(current)); } catch { /* unreadable */ } if (h !== hash) out.push(`${PROBES_FILE} differs from the frozen probes (${hash})`); }
  return out;
}

/** Run the tester once at contract time. Returns null when off, else {probes, hash, inLane, postRelease, problems}. */
export async function runProbes({ mode, wt, issueBody, requirements, repoMap, call, post, ev = () => {} }) {
  if (parseProbesMode(mode) === "off") return null;
  const rr = await call({ role: "tester", system: TESTER_SYSTEM, noTools: true, readOnly: true, resume: null, prompt: testerPrompt({ issueBody, requirements, repoMap }) });
  const probes = parseTesterOutput(rr?.text), problems = probes ? validateProbes(probes, requirements) : ["no parsable probes in the tester reply"];
  if (problems.length) { ev({ event: "PROBES_INVALID", mode, problems: problems.slice(0, 8) }); return { probes: null, problems }; }
  const hash = probesHash(probes);
  writeFileSync(join(wt, PROBES_FILE), probesText(probes));
  await post([PROBES_MARKER], renderProbes(probes, hash));
  const { inLane, postRelease } = routeProbes(probes);
  ev({ event: "PROBES_WRITTEN", mode, hash, in_lane: inLane.length, post_release: postRelease.length });
  return { probes, hash, inLane, postRelease, problems: [] };
}
