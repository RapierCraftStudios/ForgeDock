// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * #6410: area-specific falsifiable properties for the independent verifier. The area is detected from the changed paths
 * (deterministic, 0 LLM calls); each area's properties live in a small spec file `commands/verifier-areas/<area>.md`
 * (budgeted by scripts/check-spec-size.sh), never in the prompt body. A diff in no area adds nothing to the prompt.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const AREA_SPEC_DIR = fileURLToPath(new URL("../../commands/verifier-areas/", import.meta.url));

export const AREA_PATHS = Object.freeze({
  orchestration: /^bin\/(?:lean\/(?:orchestrate|sched|schedd|schedd-health|seqlease|seqreserve|sequence|seqversioned|admission|admit|lanelock|branchlock|liveness|lane|concurrency|capwait|train|mergetrain)\.mjs|engine\/(?:admission|reconcile|state|projector|phases)\.mjs)$/,
  pool: /^bin\/pool\//,
  sandbox: /^bin\/lean\/sandbox-[^/]*\.mjs$/,
});

const TEST_PATH = /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[a-z0-9]+$/i;
const norm = (p) => String(p ?? "").trim().replace(/\\/g, "/").replace(/^\.?\/+/, "");

/** Sorted names of the areas any non-test path of `files` falls in; [] for any other diff. */
export function areasOf(files = []) {
  const ps = (files ?? []).map(norm).filter((p) => p && !TEST_PATH.test(p));
  return Object.keys(AREA_PATHS).filter((a) => ps.some((p) => AREA_PATHS[a].test(p))).sort();
}

/** The `<area_properties>` block for `areas` ("" when none, or when no spec file is readable). */
export function areaPropsBlock(areas = [], { dir = AREA_SPEC_DIR, read = (f) => readFileSync(f, "utf8") } = {}) {
  const parts = [];
  // Spec files carry `install: internal` frontmatter (keeps them out of the command-docs drift check); it is not prompt text.
  for (const a of [...new Set(areas)].filter((x) => Object.hasOwn(AREA_PATHS, x)).sort()) {
    try { parts.push(`## ${a}\n${String(read(`${dir}${a}.md`)).replace(/^---\n[\s\S]*?\n---\n/, "").trim()}`); } catch { /* a missing spec adds nothing */ }
  }
  return parts.length ? `\n<area_properties>\nThe diff touches these areas. Answer each question below for the changed code with a file:line citation; report a defect only where the answer shows one.\n${parts.join("\n\n")}\n</area_properties>` : "";
}
