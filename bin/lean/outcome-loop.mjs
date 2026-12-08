// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// #6645 (#6159 G1): which outcome-loop features forge.yaml declares. Deterministic, read-only, no model call.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseForgeYaml } from "../forge-utils.mjs";
import { parseProdWatch } from "./prodwatch.mjs";
import { parseOutcomeEvidenceConfig } from "./outcomeevidence.mjs";
import { readRollouts } from "./activation.mjs";

export const OUTCOME_FEATURES = Object.freeze(["prod_watch", "rollouts", "outcome_evidence", "post_deploy"]);

/** `{on, missing}`: the features declared (and parsing) in forge.yaml under `cwd`; a missing or unreadable file means all off. */
export function readOutcomeLoop(cwd, read = (p) => readFileSync(p, "utf8")) {
  let text = "", cfg = {};
  try { text = read(join(cwd, "forge.yaml")); cfg = parseForgeYaml(text) ?? {}; } catch { return { on: [], missing: [...OUTCOME_FEATURES] }; }
  const ok = {
    prod_watch: () => parseProdWatch(text).sources.length > 0,
    rollouts: () => readRollouts(cwd, () => text) !== null,
    outcome_evidence: () => parseOutcomeEvidenceConfig(cfg.outcome_evidence) !== null,
    post_deploy: () => Boolean(cfg.post_deploy?.baselines),
  };
  const on = OUTCOME_FEATURES.filter((f) => { try { return ok[f](); } catch { return false; } });
  return { on, missing: OUTCOME_FEATURES.filter((f) => !on.includes(f)) };
}

/** The one status line; "" when all four features are configured and healthy. */
export function outcomeLoopLine(status) {
  if (!status.missing.length) return "";
  return status.on.length ? `outcome loop: on (${status.on.join(", ")})` : `outcome loop: off (${status.missing.join(", ")})`;
}
