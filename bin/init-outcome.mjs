// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// #6645: deterministic detection of outcome-loop inputs for init/adopt. Proposals are commented yaml; the user confirms by uncommenting.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const REGISTRY_FILES = [".env.example", ".env.sample", "flags.json", "flags.yaml", "flags.yml", "feature_flags.json", "feature_flags.yaml", "feature_flags.yml", "src/flags.js", "src/flags.ts", "src/config/flags.js", "src/config/flags.ts", "config/flags.yml", "config/flags.yaml", "config/flags.json", "settings.py", "config/settings.py"];
const FLAG_LINE = /^\s*["']?[A-Z][A-Z0-9_]*(?:ENABLE|ENABLED|FLAG|FEATURE|ROLLOUT)[A-Z0-9_]*["']?\s*[:=]|^\s*["']?(?:enable|feature|flag)[\w.-]*["']?\s*[:=]/im;
const METRIC_RE = /\b(prometheus|grafana|datadog|sentry|newrelic|cloudwatch|statsd|otel|opentelemetry)\b/i;
const OPS_FILES = ["docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml", "prometheus.yml", ".github/workflows/deploy.yml"];

/** `{rollouts: string[], metrics: string[], labels: string[]}`: registry files, ops/CI files naming a metrics source, outcome-class labels. Pure over `fs`. */
export function detectOutcomeLoop(cwd, fs = { existsSync, readFileSync, readdirSync }) {
  const read = (f) => { try { return String(fs.readFileSync(join(cwd, f), "utf8")); } catch { return ""; } };
  const has = (f) => { try { return fs.existsSync(join(cwd, f)); } catch { return false; } };
  const rollouts = REGISTRY_FILES.filter((f) => has(f) && FLAG_LINE.test(read(f)));
  let ci = [];
  try { ci = has(".github/workflows") ? fs.readdirSync(join(cwd, ".github", "workflows")).map((e) => `.github/workflows/${typeof e === "string" ? e : e.name}`) : []; } catch { /* none */ }
  const metrics = [...OPS_FILES, ...ci].filter((f, i, a) => a.indexOf(f) === i && has(f) && METRIC_RE.test(read(f)));
  const labels = ["outcome", "outcome-regression", "prod-incident"].filter((l) => new RegExp(`(^|[^\\w-])${l}($|[^\\w-])`).test(read(".github/labels.yml")));
  return { rollouts, metrics, labels };
}

/** Commented forge.yaml block for a detection result; "" when nothing was detected. */
export function outcomeLoopProposalYaml(d) {
  if (!d || (!d.rollouts?.length && !d.metrics?.length && !d.labels?.length)) return "";
  const out = ["", "# =============================================================================",
    "# OUTCOME LOOP (proposed by init, uncomment to enable; see docs/CONFIG.md)", "# =============================================================================", "#"];
  if (d.rollouts?.length) out.push("# rollouts:", `#   files: "${d.rollouts.join(", ")}"`);
  if (d.metrics?.length) out.push(`# Metric sources referenced by: ${d.metrics.join(", ")}`, "# prod_watch:", "#   sources:", "#     # name: {kind: ..., read: \"<read-only command>\"}", "# post_deploy:", "#   baselines: \"<metric baselines file>\"");
  if (d.labels?.length) out.push(`# outcome-class labels found: ${d.labels.join(", ")}`, "# outcome_evidence:", "#   paths:", "#     <area>: \"<glob>\"");
  return `${out.join("\n")}\n`;
}
